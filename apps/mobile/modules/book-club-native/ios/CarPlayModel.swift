// What CarPlay shows (D221), as JavaScript builds it (src/carplay/model.ts's CarPlayModel): drawn as
// is by CarPlayController.swift. Foundation only, so scripts/test-carplay-swift.sh decodes the
// shared vectors (src/carplay/carplay-vectors.json) with plain swiftc on macOS.
import Foundation

public struct CarRow: Decodable, Equatable {
  public let id: String
  public let title: String
  public let detail: String?
  public let coverBookId: String?
  public let playing: Bool
  /** Club books only: whether it plays in the car (its audiobook was opened on this phone). */
  public let playable: Bool?
}

public struct CarChapters: Decodable, Equatable {
  public let bookId: String
  public let title: String
  public let rows: [CarRow]

  /** JavaScript puts Bookmark first. Reserve the last available slot for the final chapter (D267). */
  func rows(limitedTo limit: Int) -> [CarRow] {
    guard limit > 0 else { return [] }
    guard rows.count > limit, let last = rows.last else { return rows }
    return Array(rows.prefix(limit - 1)) + [last]
  }
}

/** One choice of an action sheet (D232): its tap comes back as `id`. */
public struct CarAction: Decodable, Equatable {
  public let id: String
  public let title: String
  /** "cancel" or "destructive"; anything else is an ordinary choice. */
  public let style: String?
}

/** One state of the voice screen (D232): its title, and the SF Symbol drawn above it. */
public struct CarVoiceState: Decodable, Equatable {
  public let id: String
  public let title: String
  public let symbol: String?
}

/** The voice screen (D232): its states (at most five), the one showing, and a bar button that ends it. */
public struct CarVoice: Decodable, Equatable {
  public let states: [CarVoiceState]
  public let state: String
  public let cancel: String?
}

public struct CarNav: Decodable, Equatable {
  public let seq: Int
  /** Includes "menu" for a pushed list and "sheet" for the legacy action sheet (D352). */
  public let to: String
  public let message: String?
  /** A sheet's choices. */
  public let actions: [CarAction]?
  /** The voice screen to show, or the state to move the one showing to. */
  public let voice: CarVoice?

  public init(seq: Int, to: String, message: String? = nil, actions: [CarAction]? = nil, voice: CarVoice? = nil) {
    self.seq = seq
    self.to = to
    self.message = message
    self.actions = actions
    self.voice = voice
  }

  /** The list limit counts items across all sections. Page instead of dropping any (D352). */
  func menuPages(limitedTo limit: Int) -> [[CarAction]] {
    guard limit > 0, let actions else { return [] }
    return stride(from: 0, to: actions.count, by: limit).map { Array(actions.dropFirst($0).prefix(limit)) }
  }
}

/** Legacy button fields stay on the wire. Build 12 prefers the supplied text (D351). */
public struct CarButton: Decodable, Equatable {
  public let id: String
  public let symbol: String?
  public let system: String?
  public let text: String?

  enum Content: Equatable {
    case text(String), symbol(String), systemRate
  }

  var content: Content? {
    if let text, !text.isEmpty { return .text(text) }
    if system == "rate" { return .systemRate }
    return symbol.map(Content.symbol)
  }
}

/** Now Playing's own controls (D232): its buttons, and the title of the button that opens the chapters. */
public struct CarControls: Decodable, Equatable {
  public let buttons: [CarButton]
  public let upNext: String?
}

public struct CarModel: Decodable, Equatable {
  public let continueRow: CarRow?
  public let books: [CarRow]
  public let chapters: CarChapters?
  public let upNext: CarChapters?
  public let nav: CarNav?
  /** Absent in a model from JavaScript older than D232: Now Playing is then CarPlay's plain one. */
  public let controls: CarControls?

  enum CodingKeys: String, CodingKey {
    case continueRow = "continue"
    case books, chapters, upNext, nav, controls
  }

  public init(continueRow: CarRow?, books: [CarRow], chapters: CarChapters?, upNext: CarChapters? = nil, nav: CarNav?, controls: CarControls?) {
    self.continueRow = continueRow
    self.books = books
    self.chapters = chapters
    self.upNext = upNext
    self.nav = nav
    self.controls = controls
  }

  /**
   * The rows are the model: without them nothing is one. Navigation and Now Playing's controls
   * (D232) arrive in an update made after this build, so each decodes on its own: one of them
   * malformed is left out, and the books and chapters in the same model are still drawn.
   */
  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    continueRow = try container.decodeIfPresent(CarRow.self, forKey: .continueRow)
    books = try container.decode([CarRow].self, forKey: .books)
    chapters = try container.decodeIfPresent(CarChapters.self, forKey: .chapters)
    // Missing means an older model. An explicit null says the app has no active audiobook.
    if container.contains(.upNext) {
      do { upNext = try container.decodeIfPresent(CarChapters.self, forKey: .upNext) }
      catch { upNext = chapters }
    } else {
      upNext = chapters
    }
    nav = (try? container.decodeIfPresent(CarNav.self, forKey: .nav)) ?? nil
    controls = (try? container.decodeIfPresent(CarControls.self, forKey: .controls)) ?? nil
  }

  public static let empty = CarModel(continueRow: nil, books: [], chapters: nil, nav: nil, controls: nil)

  /** The model in `json`, or nil when it is not one (nothing is drawn from a malformed one). */
  public static func decode(_ json: String) -> CarModel? {
    guard let data = json.data(using: .utf8) else { return nil }
    return try? JSONDecoder().decode(CarModel.self, from: data)
  }
}
