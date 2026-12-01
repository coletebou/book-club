import Foundation

/// A Siri request is forwarded only to the running audiobook host (D348). An intent-only app
/// launch without a live player does not start React Native, read stored credentials or open a scene.
@MainActor
public final class BookClubSiriBridge {
  public static let shared = BookClubSiriBridge()

  private struct Request {
    let id: String
    let continuation: CheckedContinuation<String, any Error>
    let timeout: Task<Void, Never>
  }
  private var pending: Request?
  private var listener: ((String, String, String?) -> Void)?
  private var owner: UUID?

  private init() {}

  func observe(owner: UUID, emit: @escaping (String, String, String?) -> Void) {
    if self.owner != owner { stop(owner: self.owner) }
    self.owner = owner
    listener = emit
  }

  func stop(owner: UUID?) {
    guard self.owner == owner else { return }
    if let pending { cancel(id: pending.id) }
    self.owner = nil
    listener = nil
  }

  public func request(action: String, text: String) async throws -> String {
    try Task.checkCancellation()
    guard listener != nil else { return "No confirmed listening place" }
    guard pending == nil else { return "Book Club is already answering" }
    let id = UUID().uuidString
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        if Task.isCancelled {
          continuation.resume(throwing: CancellationError())
          return
        }
        let timeout = Task { @MainActor [weak self] in
          // Leave time for Siri to deliver the dialog before its background run expires.
          try? await Task.sleep(nanoseconds: 27_000_000_000)
          guard !Task.isCancelled else { return }
          self?.complete(id: id, message: "Book Club did not respond", cancelWork: true)
        }
        pending = Request(id: id, continuation: continuation, timeout: timeout)
        listener?(id, action, text)
      }
    } onCancel: {
      Task { @MainActor in self.cancel(id: id) }
    }
  }

  func finish(id: String, message: String) {
    complete(id: id, message: message, cancelWork: false)
  }

  private func complete(id: String, message: String?, cancelWork: Bool) {
    guard let request = pending, request.id == id else { return }
    pending = nil
    request.timeout.cancel()
    if cancelWork { listener?(id, "cancel", nil) }
    if let message { request.continuation.resume(returning: message) }
    else { request.continuation.resume(throwing: CancellationError()) }
  }

  private func cancel(id: String) {
    complete(id: id, message: nil, cancelWork: true)
  }
}
