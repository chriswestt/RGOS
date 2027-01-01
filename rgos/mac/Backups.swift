import AppKit
import UniformTypeIdentifiers

// Only a local menu selection can launch this helper. Neither the browser
// nor the running worker receives a filename or a backup password.
struct BackupJob: Sendable {
    enum Operation: String, Sendable {
        case create, verify, restore

        var progress: String {
            switch self {
            case .create: "Creating encrypted backup…"
            case .verify: "Verifying backup…"
            case .restore: "Restoring a copy…"
            }
        }

        var button: String {
            switch self {
            case .create: "Create Backup"
            case .verify: "Verify"
            case .restore: "Restore Copy"
            }
        }
    }

    struct Problem: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
        static let helper = Problem("The backup helper is unavailable. Check this copy of RGOS and its Node installation.")
        static let interrupted = Problem("The backup helper stopped before confirming the result. Check free space and the selected folder.")
    }

    struct Receipt: Decodable, Sendable {
        let ok: Bool
        let bots, messages, attachments, tasks, routines, notes: Int
        // Only sent when big files were left out.
        let leftOut, leftOutBytes: Int?

        var summary: String {
            "Bots · \(bots)     Messages · \(messages)     Attachments · \(attachments)\n" +
            "Tasks · \(tasks)     Routines · \(routines)     Notes · \(notes)" + leftOutNote
        }

        private var leftOutNote: String {
            guard let count = leftOut, count > 0, let bytes = leftOutBytes else { return "" }
            let size = bytes >= 1 << 30 ? String(format: "%.1f GB", Double(bytes) / Double(1 << 30))
                : "\((bytes + (1 << 20) - 1) >> 20) MB"
            return "\n\n\(count) big \(count == 1 ? "file" : "files") (\(size)) \(count == 1 ? "is" : "are") not in this backup."
        }
    }

    let operation: Operation
    let file: URL
    let into: URL?
    let home: URL

    init(_ operation: Operation, file: URL, home: URL, parent: URL? = nil) throws {
        let fs = FileManager.default
        guard file.isFileURL, file.pathExtension.lowercased() == "age", home.isFileURL,
              (operation == .restore) == (parent != nil), parent?.isFileURL != false else {
            throw Problem("Choose an RGOS backup with the .age extension.")
        }
        let into = parent.map {
            $0.appendingPathComponent("RGOS Recovery " + UUID().uuidString.prefix(12), isDirectory: true)
        }
        if let output = operation == .create ? file : into {
            let folder = output.deletingLastPathComponent().resolvingSymlinksInPath().standardizedFileURL
            let active = home.appendingPathComponent(".rgos").resolvingSymlinksInPath().standardizedFileURL
            let location = folder.pathComponents.map { $0.lowercased() }
            guard !location.starts(with: active.pathComponents.map { $0.lowercased() }) else {
                throw Problem("Choose a folder outside this Mac’s RGOS data directory.")
            }
            guard !fs.fileExists(atPath: output.path),
                  (try? fs.destinationOfSymbolicLink(atPath: output.path)) == nil else {
                throw Problem("That name is already in use. Choose a new name to keep the existing file.")
            }
        }
        if operation != .create {
            let attributes = try? fs.attributesOfItem(atPath: file.path)
            guard attributes?[.type] as? FileAttributeType == .typeRegular, fs.isReadableFile(atPath: file.path) else {
                throw Problem("Choose a readable, local RGOS backup file.")
            }
        }
        self.home = home
        self.operation = operation
        self.file = file
        self.into = into
    }

    static func validate(_ value: String, confirmation: String? = nil) throws {
        guard (16...256).contains(value.unicodeScalars.count),
              !value.unicodeScalars.contains(where: { $0 == "\n" || $0 == "\r" || $0 == "\0" }),
              value.unicodeScalars.contains(where: { !$0.properties.isWhitespace && $0.value != 0xFEFF }) else {
            throw Problem("Use 16–256 characters on a single line, including at least one non-space character.")
        }
        // Swift's == accepts canonically equivalent spellings. The helper
        // receives UTF-8 bytes, so compare the same bytes without trimming.
        if let confirmation, !value.utf8.elementsEqual(confirmation.utf8) {
            throw Problem("The passwords don’t match. Enter both again, including any spaces.")
        }
    }

    // Finish writing and close the private pipe before the child starts.
    // Only process handles, never a password or UI field, cross into a Task.
    func launch(resources: URL, password: String) throws -> Task<Receipt, Error> {
        try Self.validate(password)
        let helper = resources.appendingPathComponent("server/backup.mjs")
        guard let node = try? String(contentsOf: resources.appendingPathComponent("node.path"), encoding: .utf8),
              node.hasPrefix("/"), FileManager.default.isExecutableFile(atPath: node),
              FileManager.default.isReadableFile(atPath: helper.path) else { throw Problem.helper }
        let child = Process()
        child.executableURL = URL(fileURLWithPath: node)
        child.currentDirectoryURL = resources
        child.environment = ["HOME": home.path, "PATH": "/usr/bin:/bin"]
        var args = [helper.path, operation.rawValue]
        if operation == .create { args += ["--data", home.appendingPathComponent(".rgos/data").path] }
        args += ["--file", file.path]
        if let into { args += ["--into", into.path] }
        child.arguments = args + ["--stdin"]
        let input = Pipe(), output = Pipe()
        child.standardInput = input.fileHandleForReading
        child.standardError = FileHandle.nullDevice
        child.standardOutput = output
        do {
            var bytes = Data(password.utf8)
            bytes.append(10)
            defer { bytes.resetBytes(in: 0..<bytes.count) }
            try input.fileHandleForWriting.write(contentsOf: bytes)
            try input.fileHandleForWriting.close()
            try child.run()
        } catch { throw Problem.helper }
        try? input.fileHandleForReading.close()
        return Task.detached(priority: .userInitiated) {
            let stream = output.fileHandleForReading
            defer { try? stream.close() }
            var data = Data()
            while let bytes = try stream.read(upToCount: 4096), !bytes.isEmpty {
                guard data.count + bytes.count <= 4096 else {
                    if child.isRunning { child.terminate() }
                    throw Problem.interrupted
                }
                data.append(bytes)
            }
            child.waitUntilExit()
            return try Self.decode(data, success: child.terminationReason == .exit && child.terminationStatus == 0)
        }
    }

    static func decode(_ data: Data, success: Bool) throws -> Receipt {
        struct Failure: Decodable { let ok: Bool; let error: String }
        let decoder = JSONDecoder()
        if let failed = try? decoder.decode(Failure.self, from: data), !failed.ok,
           !failed.error.isEmpty, failed.error.utf8.count <= 320,
           failed.error.rangeOfCharacter(from: .controlCharacters) == nil {
            // The helper publishes fixed, sanitized messages. Never display
            // stderr, thrown process errors or an unparsed output buffer.
            throw Problem(failed.error)
        }
        guard success, let receipt = try? decoder.decode(Receipt.self, from: data),
              receipt.ok, [receipt.bots, receipt.messages, receipt.attachments, receipt.tasks,
                           receipt.routines, receipt.notes].allSatisfy({ $0 >= 0 }) else {
            throw Problem.interrupted
        }
        return receipt
    }
}

@MainActor
final class Backups {
    private(set) var active = false

    func start(_ operation: BackupJob.Operation) {
        guard !active, NSApp.modalWindow == nil else { return }
        active = true
        NSApp.activate(ignoringOtherApps: true)
        do {
            guard let job = try choose(operation), let work = try confirm(job) else {
                active = false
                return
            }
            let activity = progress(operation)
            Task {
                let outcome = await work.result
                activity.close()
                active = false
                switch outcome {
                case .success(let receipt): finish(job, receipt)
                case .failure(let error): report(error)
                }
            }
        } catch {
            active = false
            report(error)
        }
    }

    private func choose(_ operation: BackupJob.Operation) throws -> BackupJob? {
        let panel: NSSavePanel
        if operation == .create {
            panel = NSSavePanel()
            panel.title = "Create encrypted backup"
            panel.message = "Choose a new file for this Mac’s RGOS data. Keep a separate copy somewhere safe."
            panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            let format = DateFormatter()
            format.locale = Locale(identifier: "en_US_POSIX")
            format.dateFormat = "yyyy-MM-dd HH.mm.ss"
            panel.nameFieldStringValue = "RGOS " + format.string(from: Date()) + ".age"
        } else {
            let open = NSOpenPanel()
            open.canChooseFiles = true
            open.canChooseDirectories = false
            open.allowsMultipleSelection = false
            open.title = operation == .restore ? "Restore a copy" : "Verify backup"
            open.message = "Choose a trusted encrypted RGOS backup."
            panel = open
        }
        if let age = UTType(filenameExtension: "age") { panel.allowedContentTypes = [age] }
        panel.isExtensionHidden = false
        panel.prompt = "Continue"
        guard panel.runModal() == .OK, let file = panel.url else { return nil }
        var parent: URL?
        if operation == .restore {
            let folder = NSOpenPanel()
            folder.canChooseFiles = false
            folder.canChooseDirectories = true
            folder.canCreateDirectories = true
            folder.allowsMultipleSelection = false
            folder.title = "Choose a private location"
            folder.message = "RGOS will create a new folder here with decrypted data. Anyone with access to that folder could read your chats."
            folder.prompt = "Use This Folder"
            guard folder.runModal() == .OK, let selected = folder.url else { return nil }
            parent = selected
        }
        return try BackupJob(operation, file: file, home: FileManager.default.homeDirectoryForCurrentUser, parent: parent)
    }

    private func confirm(_ job: BackupJob) throws -> Task<BackupJob.Receipt, Error>? {
        let dialog = NSAlert()
        switch job.operation {
        case .create:
            dialog.messageText = "Protect your backup"
            dialog.informativeText = "Choose a unique password and keep it in your password manager. RGOS can’t recover it.\n\nIncludes chats, bots, tasks, routines and saved attachments. Files over 100 MB are left out. Sign-ins, phone keys, provider settings, browser drafts, Studio projects and connected memory need separate setup."
        case .verify:
            dialog.messageText = "Verify this backup?"
            dialog.informativeText = "RGOS will check the backup without changing this Mac’s chats or settings."
        case .restore:
            dialog.messageText = "Restore into a new folder?"
            dialog.informativeText = "This creates a decrypted copy with routines and unfinished work paused. Your current installation stays active and unchanged."
        }
        let password = NSSecureTextField()
        let confirmation = NSSecureTextField()
        let fields = NSStackView()
        fields.orientation = .vertical
        fields.alignment = .leading
        fields.spacing = 7
        let paths = [job.file.path, job.into.map { "Restore to " + $0.path }].compactMap { $0 }
        let location = NSTextField(wrappingLabelWithString: paths.joined(separator: "\n"))
        location.preferredMaxLayoutWidth = 334
        location.maximumNumberOfLines = 5
        location.toolTip = location.stringValue
        location.font = NSFont.systemFont(ofSize: 12)
        location.textColor = .secondaryLabelColor
        location.widthAnchor.constraint(equalToConstant: 334).isActive = true
        fields.addArrangedSubview(location)
        func add(_ field: NSSecureTextField, _ label: String) {
            fields.addArrangedSubview(NSTextField(labelWithString: label))
            field.widthAnchor.constraint(equalToConstant: 334).isActive = true
            field.setAccessibilityLabel(label)
            fields.addArrangedSubview(field)
        }
        add(password, "Backup password · 16–256 characters")
        if job.operation == .create {
            add(confirmation, "Confirm password")
            password.nextKeyView = confirmation
        }
        fields.setFrameSize(fields.fittingSize)
        dialog.accessoryView = fields
        dialog.addButton(withTitle: job.operation.button)
        dialog.addButton(withTitle: "Cancel")
        let explanation = dialog.informativeText
        defer {
            dialog.window.makeFirstResponder(nil)
            password.stringValue = ""
            confirmation.stringValue = ""
        }
        while true {
            dialog.window.initialFirstResponder = password
            guard dialog.runModal() == .alertFirstButtonReturn else { return nil }
            dialog.window.makeFirstResponder(nil)
            do {
                try BackupJob.validate(password.stringValue, confirmation: job.operation == .create ? confirmation.stringValue : nil)
            } catch {
                password.stringValue = ""
                confirmation.stringValue = ""
                dialog.informativeText = error.localizedDescription + "\n\n" + explanation
                continue
            }
            guard let resources = Bundle.main.resourceURL else { throw BackupJob.Problem.helper }
            return try job.launch(resources: resources, password: password.stringValue)
        }
    }

    private func progress(_ operation: BackupJob.Operation) -> NSPanel {
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 340, height: 94),
                            styleMask: [.titled], backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        panel.title = "RGOS · Private host"
        let spinner = NSProgressIndicator()
        spinner.style = .spinning
        spinner.startAnimation(nil)
        let title = NSTextField(labelWithString: operation.progress)
        title.font = .boldSystemFont(ofSize: 14)
        let note = NSTextField(labelWithString: "Keep RGOS open until this finishes.")
        note.font = .systemFont(ofSize: 12)
        note.textColor = .secondaryLabelColor
        let labels = NSStackView(views: [title, note])
        labels.orientation = .vertical
        labels.alignment = .leading
        let row = NSStackView(views: [spinner, labels])
        row.spacing = 14
        row.frame = NSRect(x: 22, y: 18, width: 296, height: 58)
        panel.contentView?.addSubview(row)
        panel.center()
        panel.orderFront(nil)
        return panel
    }

    private func finish(_ job: BackupJob, _ receipt: BackupJob.Receipt) {
        let dialog = NSAlert()
        let note: String
        switch job.operation {
        case .create:
            dialog.messageText = "Encrypted backup created"
            note = "Keep the password separately. Use Verify backup to check the saved file."
        case .verify:
            dialog.messageText = "Backup verified"
            note = "Your current data is unchanged."
        case .restore:
            dialog.messageText = "Recovery copy ready"
            note = "The copy is decrypted. Keep it private. Your running installation is unchanged."
        }
        let location = job.into ?? job.file
        dialog.informativeText = receipt.summary + "\n\n" + location.path + "\n\n" + note
        dialog.addButton(withTitle: "Done")
        dialog.addButton(withTitle: "Show in Finder")
        NSApp.activate(ignoringOtherApps: true)
        if dialog.runModal() == .alertSecondButtonReturn {
            NSWorkspace.shared.activateFileViewerSelecting([location])
        }
    }

    private func report(_ error: Error) {
        let dialog = NSAlert()
        dialog.alertStyle = .warning
        dialog.messageText = "Backup operation incomplete"
        dialog.informativeText = (error as? BackupJob.Problem ?? BackupJob.Problem.interrupted).localizedDescription
        NSApp.activate(ignoringOtherApps: true)
        dialog.runModal()
    }
}
