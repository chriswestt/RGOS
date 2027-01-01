import Foundation

// Exercise the Mac/Node boundary with a temporary fake helper. No app, GUI,
// credentials, live worker or user data is needed.
@main
private struct BackupTests {
    private static func rejects(_ body: () throws -> Void) {
        do { try body(); fatalError("Expected a backup validation error") }
        catch is BackupJob.Problem { }
        catch { fatalError("Unexpected error type") }
    }

    static func main() async throws {
        let fs = FileManager.default
        precondition(CommandLine.arguments.count == 2, "Pass an absolute path to Node.")
        let node = CommandLine.arguments[1]
        precondition(node.hasPrefix("/") && fs.isExecutableFile(atPath: node))
        let root = fs.temporaryDirectory.appendingPathComponent("RGOS backup tests \(UUID())")
        let resources = root.appendingPathComponent("Test App.app/Contents/Resources")
        let home = root.appendingPathComponent("Fake Home")
        let data = home.appendingPathComponent(".rgos/data")
        let file = home.appendingPathComponent("test '🗂️' $1.age")
        let helper = resources.appendingPathComponent("server/backup.mjs")
        try fs.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fs.removeItem(at: root) }
        try fs.createDirectory(at: data, withIntermediateDirectories: true)
        try fs.createDirectory(at: helper.deletingLastPathComponent(), withIntermediateDirectories: true)
        try node.write(to: resources.appendingPathComponent("node.path"), atomically: true, encoding: .utf8)
        let password = "  🐦 test input only!   "
        try BackupJob.validate(password, confirmation: password)
        try BackupJob.validate(String(repeating: "🐦", count: 256))
        try BackupJob.validate(String(repeating: "🐦", count: 16))
        for value in [String(repeating: "a", count: 15), String(repeating: "🐦", count: 257),
                      String(repeating: " ", count: 24), password + "\r", password + "\n",
                      password + "\r\n", password + "\0"] {
            rejects { try BackupJob.validate(value) }
        }
        rejects { try BackupJob.validate(password, confirmation: password + " ") }
        rejects { try BackupJob.validate(password + "é", confirmation: password + "e\u{301}") }
        rejects { _ = try BackupJob(.create, file: file.appendingPathExtension("zip"), home: home) }
        rejects { _ = try BackupJob(.restore, file: file, home: home) }
        rejects { _ = try BackupJob(.verify, file: file, home: home) }
        rejects { _ = try BackupJob(.verify, file: file, home: home, parent: home) }
        rejects { _ = try BackupJob(.create, file: data.appendingPathComponent("bad.age"), home: home) }
        let alias = home.appendingPathComponent("innocent")
        try fs.createSymbolicLink(at: alias, withDestinationURL: data)
        let linkedOutput = home.appendingPathComponent("alias.age")
        try fs.createSymbolicLink(at: linkedOutput, withDestinationURL: file)
        rejects { _ = try BackupJob(.create, file: linkedOutput, home: home) }

        let payload = #"{"ok":true,"bots":1,"messages":2,"attachments":3,"tasks":4,"routines":5,"notes":6}"#
        let valid = Data(payload.utf8)
        rejects { _ = try BackupJob.decode(valid, success: false) }
        for invalid in ["", "{\"ok\":true}", payload + "\nother data", payload.replacingOccurrences(of: ":2", with: ":-1")] {
            rejects { _ = try BackupJob.decode(Data(invalid.utf8), success: true) }
        }
        let whole = try BackupJob.decode(valid, success: true)
        precondition(!whole.summary.contains("not in this backup"))
        for (extra, note) in [
            (#""leftOut":3,"leftOutBytes":5476083302"#, "3 big files (5.1 GB) are not in this backup."),
            (#""leftOut":1,"leftOutBytes":314572800"#, "1 big file (300 MB) is not in this backup.")
        ] {
            let short = Data((payload.dropLast() + "," + extra + "}").utf8)
            let summary = try BackupJob.decode(short, success: true).summary
            precondition(summary.hasSuffix(note))
        }
        let create = try BackupJob(.create, file: file, home: home)
        rejects { _ = try create.launch(resources: resources, password: password) }
        let double = #"""
        import fs from 'node:fs'
        import path from 'node:path'
        import assert from 'node:assert/strict'
        const home = process.env.HOME
        const [action, ...args] = process.argv.slice(2)
        assert.equal(fs.readFileSync(0, 'utf8'), '  🐦 test input only!   \n')
        assert.equal(process.env.PATH, '/usr/bin:/bin')
        assert.equal(process.env.RGOS_TEST_NO_FORWARD, undefined)
        assert.equal(JSON.stringify(process.env).includes('test input only!'), false)
        assert.equal(path.basename(home),'Fake Home')
        const file = path.join(home,"test '🗂️' $1.age")
        const expected = ['--file', file, '--stdin']
        if(action === 'create') expected.unshift('--data',path.join(home,'.rgos/data'))
        else if(action === 'restore'){
          assert.equal(path.dirname(args[3]), home)
          assert.match(path.basename(args[3]), /^RGOS Recovery [A-F0-9-]+$/)
          assert(!fs.existsSync(args[3]))
          expected.splice(2,0,'--into',args[3])
        }else assert.equal(action,'verify')
        assert.deepEqual(args,expected)
        if(action === 'create') fs.writeFileSync(file, 'fixture', {flag:'wx'})
        else assert.equal(fs.readFileSync(file,'utf8'), 'fixture')
        console.log('\#(payload)')
        """#
        try double.write(to: helper, atomically: true, encoding: .utf8)
        setenv("RGOS_TEST_NO_FORWARD", "test", 1)
        for operation in [BackupJob.Operation.create, .verify, .restore] {
            let job = try BackupJob(operation, file: file, home: home, parent: operation == .restore ? home : nil)
            let receipt = try await job.launch(resources: resources, password: password).value
            precondition(receipt.bots == 1 && receipt.messages == 2 && receipt.attachments == 3 &&
                         receipt.tasks == 4 && receipt.routines == 5 && receipt.notes == 6)
            if operation == .restore {
                let another = try BackupJob(.restore, file: file, home: home, parent: home)
                precondition(job.into != nil && another.into != job.into)
            }
        }
        rejects { _ = try BackupJob(.create, file: file, home: home) }
        rejects { _ = try BackupJob(.verify, file: linkedOutput, home: home) }
        rejects { _ = try BackupJob(.restore, file: file, home: home, parent: alias) }
        let original = try String(contentsOf: file, encoding: .utf8)
        precondition(original == "fixture")
        let verify = try BackupJob(.verify, file: file, home: home)
        for (source, message) in [
            (#"console.error('internal');console.log('{"ok":false,"error":"Check your backup."}');process.exitCode=1"#,
             "Check your backup."),
            ("console.log('X'.repeat(5000))", BackupJob.Problem.interrupted.localizedDescription),
            ("console.error('internal');process.exitCode=1", BackupJob.Problem.interrupted.localizedDescription)
        ] {
            try source.write(to: helper, atomically: true, encoding: .utf8)
            do {
                _ = try await verify.launch(resources: resources, password: password).value
                fatalError("Invalid helper result accepted")
            } catch let error as BackupJob.Problem {
                precondition(error.localizedDescription == message)
            }
        }
        print("Mac backup actions, password handling, isolated helper and recovery paths passed.")
    }
}
