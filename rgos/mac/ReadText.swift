import CoreGraphics
import Foundation
import ImageIO
import Vision

// A short-lived, byte-in / JSON-out process. No file paths, URLs, PDF actions,
// or user-controlled options. Only rasterized pixels reach Vision.
@main
enum ReadText {
    enum Failure: String, Error {
        case format, size, locked, annotated, empty, failed
    }

    static let maxSide = 2048
    static let maxBytes = 16 * 1024 * 1024
    static let maxPages = 3

    static func input() throws -> Data {
        var data = Data()
        while let part = try FileHandle.standardInput.read(upToCount: 65536), !part.isEmpty {
            guard data.count + part.count <= maxBytes else { throw Failure.size }
            data.append(part)
        }
        return data
    }

    static func image(_ data: Data) throws -> CGImage {
        let options = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, options),
              let type = CGImageSourceGetType(source),
              ["public.png", "public.jpeg", "org.webmproject.webp"].contains(type as String),
              CGImageSourceGetStatus(source) == .statusComplete,
              CGImageSourceGetCount(source) == 1,
              let info = CGImageSourceCopyPropertiesAtIndex(source, 0, options) as? [CFString: Any],
              let width = info[kCGImagePropertyPixelWidth] as? Int,
              let height = info[kCGImagePropertyPixelHeight] as? Int else { throw Failure.format }
        guard (1...8192).contains(width), (1...8192).contains(height),
              width * height <= 32_000_000 else { throw Failure.size }
        let thumbnail: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxSide
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbnail as CFDictionary)
        else { throw Failure.format }
        return image
    }

    static func render(_ page: CGPDFPage) throws -> CGImage {
        // Quartz draws page content without annotations. Don't expose text
        // that a mark-up or a redaction annotation could visually obscure.
        var annotations: CGPDFArrayRef?
        if let dictionary = page.dictionary,
           CGPDFDictionaryGetArray(dictionary, "Annots", &annotations),
           let annotations, CGPDFArrayGetCount(annotations) > 0 { throw Failure.annotated }
        let box = page.getBoxRect(.cropBox)
        guard (1...30000).contains(box.width), (1...30000).contains(box.height),
              abs(box.origin.x) < 1e6, abs(box.origin.y) < 1e6 else { throw Failure.size }
        let scale = CGFloat(maxSide) / max(box.width, box.height)
        let rotated = page.rotationAngle % 180 != 0
        let width = min(maxSide, Int(ceil((rotated ? box.height : box.width) * scale)))
        let height = min(maxSide, Int(ceil((rotated ? box.width : box.height) * scale)))
        let rect = CGRect(x: 0, y: 0, width: width, height: height)
        guard let context = CGContext(data: nil, width: width, height: height,
                                      bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { throw Failure.failed }
        context.setFillColor(gray: 1, alpha: 1)
        context.fill(rect)
        context.concatenate(page.getDrawingTransform(.cropBox, rect: rect, rotate: 0, preserveAspectRatio: true))
        context.drawPDFPage(page)
        guard let image = context.makeImage() else { throw Failure.failed }
        return image
    }

    static func recognize(_ image: CGImage) throws -> String {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        if #available(macOS 13.0, *) { request.automaticallyDetectsLanguage = true }
        try VNImageRequestHandler(cgImage: image).perform([request])
        let lines = request.results ?? []
        guard lines.count <= 1500 else { throw Failure.size }
        return lines.compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
    }

    static func read(_ data: Data) throws -> [String: Any] {
        var pages = 1
        var text = ""
        if data.starts(with: "%PDF-".utf8) {
            guard let provider = CGDataProvider(data: data as CFData),
                  let pdf = CGPDFDocument(provider) else { throw Failure.format }
            guard !pdf.isEncrypted, pdf.isUnlocked, pdf.allowsCopying else { throw Failure.locked }
            pages = pdf.numberOfPages
            guard pages > 0 else { throw Failure.format }
            for index in 1...min(maxPages, pages) {
                let part = try autoreleasepool {
                    guard let page = pdf.page(at: index) else { throw Failure.format }
                    return try recognize(render(page))
                }
                if !part.isEmpty { text += (text.isEmpty ? "" : "\n\n") + part }
            }
        } else {
            text = try recognize(image(data))
        }
        guard !text.isEmpty else { throw Failure.empty }
        guard text.utf8.count <= 65536 else { throw Failure.size }
        return ["text": text, "partial": pages > maxPages]
    }

    static func main() {
        let result: [String: Any]
        do {
            result = try read(input())
        } catch {
            result = ["error": ((error as? Failure) ?? .failed).rawValue]
        }
        if let body = try? JSONSerialization.data(withJSONObject: result) {
            FileHandle.standardOutput.write(body)
        }
    }
}
