@preconcurrency import Dispatch
import Foundation
import Network
import Security
import CryptoKit

struct BridgeError: LocalizedError {
    let status: Int
    let message: String
    var errorDescription: String? { message }

    static let malformed = BridgeError(status: 400, message: "请求格式错误")
    static let tooLarge = BridgeError(status: 413, message: "请求过大")
    static let badIdentity = BridgeError(status: 500, message: "无法读取桥接证书或私钥")
}

enum BridgeCrypto {
    static func hash(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    static func equal(_ first: String, _ second: String) -> Bool {
        let a = Array(first.utf8), b = Array(second.utf8)
        guard a.count == b.count else { return false }
        var mismatch: UInt8 = 0
        for i in a.indices { mismatch |= a[i] ^ b[i] }
        return mismatch == 0
    }

    // Keep pairing state and the private key out of shared preferences and the old app's directory.
    static func write(_ data: Data, to url: URL) throws {
        let dir = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        try data.write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    static func identity(directory: URL, legacy: URL?) throws -> (sec_identity_t, String) {
        let cert = directory.appendingPathComponent("server.pem")
        let key = directory.appendingPathComponent("server-key.pem")
        let files = FileManager.default
        if !files.fileExists(atPath: key.path), !files.fileExists(atPath: cert.path), let legacy {
            let source = legacy.appendingPathComponent("bridge")
            let oldKey = source.appendingPathComponent("server-key.pem")
            let oldCert = source.appendingPathComponent("server.pem")
            if files.fileExists(atPath: oldKey.path), files.fileExists(atPath: oldCert.path) {
                try write(Data(contentsOf: oldKey), to: key)
                try write(Data(contentsOf: oldCert), to: cert)
            }
        }
        if !files.fileExists(atPath: key.path) {
            guard !files.fileExists(atPath: cert.path) else { throw BridgeError.badIdentity }
            let pem = P256.Signing.PrivateKey().pemRepresentation
            try write(Data(pem.utf8), to: key)
        }
        if !files.fileExists(atPath: cert.path) || !validCertificate(cert) {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
            process.arguments = ["req", "-new", "-x509", "-key", key.path, "-sha256",
                                 "-days", "3650", "-subj", "/CN=Cindy Status Bridge"]
            let output = Pipe()
            process.standardOutput = output
            process.standardError = FileHandle.nullDevice
            try process.run()
            let data = output.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            guard process.terminationStatus == 0 else { throw BridgeError.badIdentity }
            try write(data, to: cert)
        }
        let keyPEM = try String(contentsOf: key, encoding: .utf8)
        let signingKey = try P256.Signing.PrivateKey(pemRepresentation: keyPEM)
        let params: [CFString: Any] = [kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
                                       kSecAttrKeyClass: kSecAttrKeyClassPrivate]
        let pem = try String(contentsOf: cert, encoding: .utf8)
        let body = pem.split(whereSeparator: \.isNewline).filter { !$0.hasPrefix("---") }.joined()
        guard let der = Data(base64Encoded: body),
              let certificate = SecCertificateCreateWithData(nil, der as CFData),
              let privateKey = SecKeyCreateWithData(signingKey.x963Representation as CFData, params as CFDictionary, nil),
              let identity = SecIdentityCreate(nil, certificate, privateKey),
              let tls = sec_identity_create(identity) else { throw BridgeError.badIdentity }
        let fingerprint = hash(der).uppercased()
        let code = stride(from: 0, to: 16, by: 4).map { String(fingerprint.dropFirst($0).prefix(4)) }.joined(separator: " ")
        return (tls, code)
    }

    private static func validCertificate(_ url: URL) -> Bool {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
        process.arguments = ["x509", "-noout", "-in", url.path, "-checkend", "2592000"]
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return false }
        process.waitUntilExit()
        return process.terminationStatus == 0
    }
}

struct BridgeRequest {
    let method: String
    let path: String
    let query: [String: String]
    let authorization: String
    let body: JSONObject

    // One request per TLS connection. Limit both decoded bytes and framing overhead.
    static func parse(_ data: Data) throws -> Self? {
        let separator = Data("\r\n\r\n".utf8)
        guard data.count <= 98_304 else { throw BridgeError.tooLarge }
        guard let end = data.range(of: separator) else {
            if data.count > 16_384 { throw BridgeError.tooLarge }
            return nil
        }
        guard end.lowerBound <= 16_384 else { throw BridgeError.tooLarge }
        guard let headers = String(data: data[..<end.lowerBound], encoding: .utf8) else { throw BridgeError.malformed }
        let lines = headers.components(separatedBy: "\r\n")
        let request = lines[0].split(separator: " ")
        guard request.count == 3, request[1].hasPrefix("/"), !request[1].hasPrefix("//"),
              ["HTTP/1.0", "HTTP/1.1"].contains(String(request[2])),
              let url = URLComponents(string: String(request[1])) else { throw BridgeError.malformed }
        var fields = [String: String]()
        for line in lines.dropFirst() {
            guard let split = line.firstIndex(of: ":") else { throw BridgeError.malformed }
            let name = line[..<split].lowercased()
            guard !name.isEmpty, fields[name] == nil else { throw BridgeError.malformed }
            fields[name] = line[line.index(after: split)...].trimmingCharacters(in: .whitespaces)
        }
        let buffer = data[end.upperBound...]
        let bytes: Data
        if let encoding = fields["transfer-encoding"] {
            guard encoding.lowercased() == "chunked", fields["content-length"] == nil else { throw BridgeError.malformed }
            guard let decoded = try chunks(buffer) else { return nil }
            bytes = decoded
        } else {
            guard let size = Int(fields["content-length"] ?? "0"), size >= 0 else { throw BridgeError.malformed }
            guard size <= 65_536 else { throw BridgeError.tooLarge }
            guard buffer.count >= size else { return nil }
            bytes = buffer.prefix(size)
        }
        var body = JSONObject()
        if request[0] == "POST", !bytes.isEmpty {
            guard let parsed = try? JSONSerialization.jsonObject(with: bytes) as? JSONObject else { throw BridgeError.malformed }
            body = parsed
        }
        var query = [String: String]()
        for field in url.queryItems ?? [] where query[field.name] == nil { query[field.name] = field.value ?? "" }
        return Self(method: String(request[0]), path: url.path, query: query,
                    authorization: fields["authorization"] ?? "", body: body)
    }

    private static func chunks(_ input: Data) throws -> Data? {
        var output = Data()
        var index = input.startIndex
        let crlf = Data([13, 10])
        while let end = input[index...].range(of: crlf) {
            let token = String(decoding: input[index..<end.lowerBound].prefix { $0 != 59 }, as: UTF8.self)
            guard let size = Int(token, radix: 16), size >= 0 else { throw BridgeError.malformed }
            guard size <= 65_536 - output.count else { throw BridgeError.tooLarge }
            let next = end.upperBound + size
            guard next + 2 <= input.endIndex else { return nil }
            guard input[next..<(next + 2)] == crlf else { throw BridgeError.malformed }
            if size == 0 { return output }
            output.append(input[end.upperBound..<next])
            index = next + 2
        }
        return nil
    }
}

@MainActor
final class BridgeServer {
    private let listener: NWListener
    private var active = [ObjectIdentifier: NWConnection]()
    private var closed = false
    var onState: ((Bool, String) -> Void)?
    var handle: ((BridgeRequest, String, String) async -> (Int, JSONObject))?

    init(port: UInt16, loopback: Bool, identity: sec_identity_t) throws {
        let tls = NWProtocolTLS.Options()
        sec_protocol_options_set_min_tls_protocol_version(tls.securityProtocolOptions, .TLSv12)
        sec_protocol_options_set_local_identity(tls.securityProtocolOptions, identity)
        let parameters = NWParameters(tls: tls)
        let host: NWEndpoint.Host = loopback ? "127.0.0.1" : "0.0.0.0"
        parameters.requiredLocalEndpoint = .hostPort(host: host, port: NWEndpoint.Port(rawValue: port)!)
        listener = try NWListener(using: parameters)
    }

    func start() {
        listener.stateUpdateHandler = { [weak self] state in
            MainActor.assumeIsolated {
                guard let self, !self.closed else { return }
                switch state {
                case .ready: self.onState?(true, "")
                case .failed(let error):
                    self.onState?(false, error == .posix(.EADDRINUSE) ? "端口已被占用，请更换端口重试" : "桥接服务启动失败：\(error)")
                    self.stop()
                default: break
                }
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            MainActor.assumeIsolated {
                guard let self, !self.closed, self.active.count < 32 else { connection.cancel(); return }
                let id = ObjectIdentifier(connection)
                self.active[id] = connection
                connection.stateUpdateHandler = { [weak self] state in
                    MainActor.assumeIsolated {
                        switch state {
                        case .cancelled, .failed: self?.active.removeValue(forKey: id)
                        default: break
                        }
                    }
                }
                connection.start(queue: .main)
                let deadline = DispatchWorkItem { [weak connection] in connection?.cancel() }
                DispatchQueue.main.asyncAfter(deadline: .now() + 15, execute: deadline)
                self.read(connection, Data(), deadline)
            }
        }
        listener.start(queue: .main)
    }

    func stop() {
        closed = true
        onState = nil
        handle = nil
        listener.cancel()
        active.values.forEach { $0.cancel() }
        active.removeAll()
    }

    private static func address(_ endpoint: NWEndpoint?) -> String {
        guard case let .hostPort(host, _) = endpoint else { return "" }
        return String(describing: host).components(separatedBy: "%")[0].replacingOccurrences(of: "::ffff:", with: "")
    }

    private func read(_ connection: NWConnection, _ buffer: Data, _ deadline: DispatchWorkItem) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self, connection] data, _, complete, error in
            MainActor.assumeIsolated {
                guard let self, !self.closed, error == nil, let data, !data.isEmpty else { connection.cancel(); return }
                let received = buffer + data
                do {
                    guard let request = try BridgeRequest.parse(received) else {
                        if complete { throw BridgeError.malformed }
                        self.read(connection, received, deadline)
                        return
                    }
                    deadline.cancel()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 120) { [weak connection] in connection?.cancel() }
                    let ip = Self.address(connection.endpoint)
                    let local = Self.address(connection.currentPath?.localEndpoint)
                    Task { @MainActor in
                        guard !self.closed, let handle = self.handle else { connection.cancel(); return }
                        let result = await handle(request, ip, local)
                        if !self.closed { self.respond(connection, result.0, result.1) }
                    }
                } catch let issue as BridgeError {
                    self.respond(connection, issue.status, ["error": issue.message])
                } catch { self.respond(connection, 400, ["error": "请求格式错误"]) }
            }
        }
    }

    private func respond(_ connection: NWConnection, _ status: Int, _ payload: JSONObject) {
        guard JSONSerialization.isValidJSONObject(payload),
              let data = try? JSONSerialization.data(withJSONObject: payload) else {
            respond(connection, 500, ["error": "响应数据格式错误"])
            return
        }
        let reasons = [200: "OK", 201: "Created", 202: "Accepted", 400: "Bad Request",
                       401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 409: "Conflict",
                       413: "Content Too Large", 429: "Too Many Requests", 500: "Internal Server Error", 503: "Service Unavailable"]
        let headers = ["HTTP/1.1 \(status) \(reasons[status] ?? "")",
                       "Content-Type: application/json; charset=utf-8", "Content-Length: \(data.count)",
                       "Cache-Control: no-store", "X-Content-Type-Options: nosniff", "X-Frame-Options: DENY",
                       "Connection: close", "", ""]
        let response = Data(headers.joined(separator: "\r\n").utf8) + data
        connection.send(content: response, completion: .contentProcessed { _ in connection.cancel() })
    }
}
