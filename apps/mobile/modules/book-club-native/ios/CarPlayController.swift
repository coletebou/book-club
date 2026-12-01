// CarPlay (D221): an audio app's templates, drawn from the model JavaScript gives
// (src/carplay/model.ts, CarPlayModel.swift), with every tap sent back to it as the row's id. The
// player is the app's one AVPlayer (expo-audio, driven by NativeAudioEngine.ts), so the Now Playing
// screen is CarPlay's own, fed by the same Now Playing info and remote commands as the lock screen.
// The scene delegate that connects this is in the app target, and only in a build whose config has
// CarPlay on (plugins/with-carplay.ts): in any other build none of this ever runs.
//
// Now Playing's own buttons, the chapters behind its Up Next button, an action sheet and the voice
// screen (D232) are drawn from the model too, so what they are and what they do is JavaScript's,
// and can change without a new build. A model without them draws CarPlay's plain Now Playing.
//
// Every call that shows a template passes a completion: CarPlay throws when one fails with none
// (a second alert while one is up, a template already on the stack), and a throw there ends the app.
// A template the app's category may not show throws too (CarPlay Developer Guide, "Templates"), so
// the action sheet (an audio app's from iOS 17) and the voice screen (from iOS 27) are shown only
// where they exist, and JavaScript is told where they do not.
//
// No text here asks the driver to use the phone (the guide's guideline 2): it states the condition.
import AVFoundation
import CarPlay
import Foundation
import OSLog
import UIKit

public final class BookClubCarPlay: NSObject, CPNowPlayingTemplateObserver, CPInterfaceControllerDelegate {
  public static let shared = BookClubCarPlay()
  private static let log = Logger(subsystem: "ai.badland.books", category: "CarPlay")

  /** Now Playing takes at most five buttons (CPNowPlayingTemplate.updateNowPlayingButtons). */
  static let maximumButtons = 5

  private var interface: CPInterfaceController?
  let connection = CarPlayConnection()
  public var isConnected: Bool { connection.isConnected }
  /** The car's templates: made when a car connects, never in a build or a run without one. */
  private var screens: Screens?
  private var model = CarModel.empty
  private var navSeq = 0
  private var covers: [String: UIImage] = [:]
  /** What Now Playing's buttons were last drawn from; drawn again only when it changes. */
  private var drawnControls: CarControls?
  private var controlsDrawn = false
  /** The chapters pushed from Now Playing's Up Next button, while they are on the stack. */
  private weak var upNextList: CPListTemplate?
  private weak var menuList: CPListTemplate?
  private var menuSeq: Int?
  private var menuTransition = false
  private var menuLimit = 0
  private var sessionConfiguration: CPSessionConfiguration?
  /** The voice screen, while it is up, and the states it was made with. */
  private var voice: CPVoiceControlTemplate?
  private var voiceStates: [CarVoiceState] = []

  private struct Screens {
    let tabs: CPTabBarTemplate
    let continueList: CPListTemplate
    let booksList: CPListTemplate
    let chaptersList: CPListTemplate
  }

  private override init() {
    super.init()
  }

  /** The car connected (BookClubCarPlaySceneDelegate): the tabs, drawn from the model as it is now. */
  public func connect(_ interface: CPInterfaceController) {
    // Close capture at the native edge before changing the category (D266).
    connection.setConnected(true)
    applyPlaybackCategory(for: interface, retry: true)
    let continueList = CPListTemplate(title: "Continue", sections: [])
    continueList.tabImage = UIImage(systemName: "play.circle")
    continueList.emptyViewTitleVariants = ["Nothing to continue"]
    continueList.emptyViewSubtitleVariants = ["Audiobooks you have started appear here"]
    let booksList = CPListTemplate(title: "Club Books", sections: [])
    booksList.tabImage = UIImage(systemName: "books.vertical")
    booksList.emptyViewTitleVariants = ["No club books"]
    booksList.emptyViewSubtitleVariants = ["Your clubs' books appear here once you are signed in"]
    let chaptersList = CPListTemplate(title: "Chapters", sections: [])
    chaptersList.tabImage = UIImage(systemName: "list.bullet")
    chaptersList.emptyViewTitleVariants = ["No audiobook yet"]
    let tabs = CPTabBarTemplate(templates: [continueList, booksList, chaptersList])
    let nowPlaying = CPNowPlayingTemplate.shared
    nowPlaying.isUpNextButtonEnabled = false
    nowPlaying.isAlbumArtistButtonEnabled = false
    nowPlaying.add(self)
    interface.delegate = self
    self.interface = interface
    sessionConfiguration = CPSessionConfiguration(delegate: self)
    screens = Screens(tabs: tabs, continueList: continueList, booksList: booksList, chaptersList: chaptersList)
    controlsDrawn = false
    draw()
    interface.setRootTemplate(tabs, animated: false) { _, _ in }
  }

  private func applyPlaybackCategory(for interface: CPInterfaceController, retry: Bool) {
    do {
      try AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [])
    } catch {
      Self.log.error("CarPlay playback category failed: \((error as NSError).code, privacy: .public)")
      guard retry else { return }
      DispatchQueue.main.async { [weak self, weak interface] in
        guard let self, let interface, self.interface === interface, self.isConnected else { return }
        self.applyPlaybackCategory(for: interface, retry: false)
      }
    }
  }

  public func disconnect(_ disconnected: CPInterfaceController) {
    guard interface === disconnected else { return }
    CPNowPlayingTemplate.shared.remove(self)
    interface?.delegate = nil
    interface = nil
    sessionConfiguration = nil
    screens = nil
    voice = nil
    voiceStates = []
    upNextList = nil
    menuList = nil
    menuSeq = nil
    menuTransition = false
    controlsDrawn = false
    // The page may have the player back now (NativeAudioEngine's `carDisconnected`).
    connection.setConnected(false)
  }

  /** A new model from JavaScript (its JSON): kept, drawn while a car is connected, and its navigation followed once. */
  func setModel(_ json: String) {
    guard let next = CarModel.decode(json) else { return }
    DispatchQueue.main.async {
      // The App Group's covers may have changed with the books.
      if next.books != self.model.books { self.covers = [:] }
      self.model = next
      self.draw()
      if let nav = next.nav, nav.seq != self.navSeq {
        self.navSeq = nav.seq
        self.follow(nav)
      }
    }
  }

  private func send(_ id: String) {
    connection.send(id)
  }

  private func draw() {
    guard let screens else { return }
    screens.continueList.updateSections(model.continueRow.map { [CPListSection(items: [item($0)])] } ?? [])
    let books = model.books.prefix(max(0, Int(CPListTemplate.maximumItemCount)))
    screens.booksList.updateSections(books.isEmpty ? [] : [CPListSection(items: books.map(item))])
    screens.chaptersList.updateSections(chapterSections(model.chapters))
    upNextList?.updateSections(chapterSections(model.upNext))
    drawControls()
  }

  /** Now Playing's buttons and its Up Next button (D232), from the model; none of either without `controls`. */
  private func drawControls() {
    let controls = model.controls
    let nowPlaying = CPNowPlayingTemplate.shared
    let enableUpNext = controls?.upNext != nil && model.upNext != nil
    if nowPlaying.isUpNextButtonEnabled != enableUpNext { nowPlaying.isUpNextButtonEnabled = enableUpNext }
    if controlsDrawn && controls == drawnControls { return }
    controlsDrawn = true
    drawnControls = controls
    nowPlaying.updateNowPlayingButtons((controls?.buttons ?? []).compactMap(button).prefix(BookClubCarPlay.maximumButtons).map { $0 })
    if let title = controls?.upNext { nowPlaying.upNextTitle = title }
  }

  /** The selected speed label, an SF Symbol, or the stock rate button for older models. */
  private func button(_ button: CarButton) -> CPNowPlayingButton? {
    let tapped: (CPNowPlayingButton) -> Void = { [weak self] _ in self?.send("control:\(button.id)") }
    switch button.content {
    case .text(let label):
      let scale = interface?.carTraitCollection.displayScale ?? 2
      let image = CarPlayRateImage.make(label, scale: scale > 0 ? scale : 2)
      return CPNowPlayingImageButton(image: image, handler: tapped)
    case .systemRate:
      return CPNowPlayingPlaybackRateButton(handler: tapped)
    case .symbol(let symbol):
      guard let image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .medium)) else { return nil }
      return CPNowPlayingImageButton(image: image, handler: tapped)
    case nil:
      return nil
    }
  }

  private func chapterSections(_ chapters: CarChapters?) -> [CPListSection] {
    guard let chapters else { return [] }
    let rows = chapters.rows(limitedTo: Int(CPListTemplate.maximumItemCount))
    return [CPListSection(items: rows.map(item), header: chapters.title, sectionIndexTitle: nil)]
  }

  private func item(_ row: CarRow) -> CPListItem {
    let item = CPListItem(text: row.title, detailText: row.detail, image: row.coverBookId.flatMap(cover))
    item.isPlaying = row.playing
    item.handler = { [weak self] _, completion in
      self?.send(row.id)
      completion()
    }
    return item
  }

  private func follow(_ nav: CarNav) {
    guard let interface, let screens, !menuTransition else { return }
    if let list = menuList, closeMenu(list, then: { [weak self] closed in
      guard let self, let latest = self.model.nav else { return }
      if !closed && latest.to == "menu" { self.send("menu:unavailable:\(latest.seq)") }
      else { self.follow(latest) }
    }) { return }
    switch nav.to {
    case "nowPlaying":
      // Already showing, on the stack under the chapters, or not there yet.
      let nowPlaying = CPNowPlayingTemplate.shared
      if interface.topTemplate === nowPlaying { break }
      if interface.templates.contains(where: { $0 === nowPlaying }) {
        interface.pop(to: nowPlaying, animated: true) { _, _ in }
      } else {
        interface.pushTemplate(nowPlaying, animated: true) { _, _ in }
      }
    case "chapters":
      if #available(iOS 17.0, *) {
        screens.tabs.select(screens.chaptersList)
      } else {
        interface.pushTemplate(CPListTemplate(title: "Chapters", sections: chapterSections(model.chapters)), animated: true) { _, _ in }
      }
    case "message":
      present(CPAlertTemplate(titleVariants: [nav.message ?? ""], actions: [
        CPAlertAction(title: "OK", style: .default) { [weak self] _ in self?.dismiss() },
      ]))
    case "menu":
      showMenu(nav, on: interface)
    case "sheet":
      guard let choices = nav.actions, !choices.isEmpty else { break }
      let available = choices.contains { $0.id == "cancel" || $0.style == "cancel" }
        ? choices : choices + [CarAction(id: "cancel", title: "Cancel", style: nil)]
      // Old bundles may still send an unpaged sheet. Keep all choices reachable in build 12.
      if available.count > 3 {
        showMenu(nav, on: interface)
        break
      }
      let actions = available.map { action in
        CPAlertAction(title: action.title, style: action.style == "destructive" ? .destructive : .default) { [weak self] _ in
          self?.dismiss()
          self?.send("control:\(action.id)")
        }
      }
      // An audio app may show an action sheet from iOS 17; before it CarPlay throws.
      if #available(iOS 17.0, *) {
        present(CPActionSheetTemplate(title: nav.message, message: nil, actions: actions))
      } else {
        send("sheet:unavailable")
      }
    case "voice":
      if let voice = nav.voice { showVoice(voice) }
    case "dismiss":
      dismiss()
    default:
      break
    }
  }

  private func showMenu(_ nav: CarNav, on interface: CPInterfaceController) {
    menuLimit = CPListTemplate.maximumItemCount
    let pages = nav.menuPages(limitedTo: menuLimit)
    guard !pages.isEmpty else { send("menu:unavailable:\(nav.seq)"); return }
    let list = CPListTemplate(title: nav.message, sections: [])
    menuList = list
    menuSeq = nav.seq
    menuTransition = true
    drawMenuPage(0, pages: pages, in: list)
    let push = { [weak self, weak interface] in
      guard let self, let interface, self.interface === interface else { return }
      guard self.navSeq == nav.seq else {
        self.menuList = nil
        self.menuSeq = nil
        self.finishMenuTransition(after: nav.seq)
        return
      }
      interface.pushTemplate(list, animated: true) { [weak self, weak interface] ok, _ in
        guard let self, let interface, self.interface === interface else { return }
        if !ok {
          self.menuList = nil
          self.menuSeq = nil
          self.send("menu:unavailable:\(nav.seq)")
        }
        self.finishMenuTransition(after: nav.seq)
      }
    }
    if interface.presentedTemplate != nil {
      voice = nil
      interface.dismissTemplate(animated: false) { _, _ in push() }
    } else {
      push()
    }
  }

  /** While a list is moving, only the newest waiting navigation matters. */
  private func finishMenuTransition(after seq: Int) {
    menuTransition = false
    if let latest = model.nav, latest.seq != seq { follow(latest) }
  }

  private func drawMenuPage(_ index: Int, pages: [[CarAction]], in list: CPListTemplate) {
    let actions = pages.isEmpty ? [] : pages[index]
    let rows = actions.map { action in
      let row = CPListItem(text: action.title, detailText: nil)
      row.handler = { [weak self, weak list] _, completion in
        completion()
        guard let self, let list, let seq = self.menuSeq, self.navSeq == seq else { return }
        self.closeMenu(list) { [weak self] closed in
          guard let self else { return }
          if self.navSeq == seq {
            if closed { self.send("control:\(action.id)") }
          } else if let latest = self.model.nav {
            self.follow(latest)
          }
        }
      }
      return row
    }
    list.updateSections(rows.isEmpty ? [] : [CPListSection(items: rows)])
    // More uses the bar so every available row stays usable, including at a one-row limit.
    list.trailingNavigationBarButtons = index + 1 < pages.count ? [
      CPBarButton(title: "More") { [weak self, weak list] _ in
        guard let self, let list, self.menuList === list, self.interface?.topTemplate === list else { return }
        self.drawMenuPage(index + 1, pages: pages, in: list)
      },
    ] : []
  }

  @discardableResult
  private func closeMenu(_ list: CPListTemplate, then: @escaping (Bool) -> Void) -> Bool {
    guard let interface, menuList === list else { return false }
    let seq = menuSeq
    menuList = nil
    menuSeq = nil
    guard interface.topTemplate === list else { return false }
    menuTransition = true
    interface.popTemplate(animated: true) { [weak self, weak interface] ok, _ in
      guard let self, let interface, self.interface === interface else { return }
      self.menuTransition = false
      if !ok && interface.topTemplate === list {
        if self.navSeq == seq {
          self.menuList = list
          self.menuSeq = seq
        } else {
          list.updateSections([])
          list.trailingNavigationBarButtons = []
        }
      }
      then(ok)
    }
    return true
  }

  /** Shows a template over the others, in place of one already up: CarPlay takes one at a time. */
  private func present(_ template: CPTemplate, then: (() -> Void)? = nil) {
    guard let interface else { return }
    let show = { interface.presentTemplate(template, animated: true) { ok, _ in if ok { then?() } } }
    if interface.presentedTemplate != nil {
      voice = nil
      interface.dismissTemplate(animated: false) { _, _ in show() }
    } else {
      show()
    }
  }

  private func dismiss() {
    voice = nil
    interface?.dismissTemplate(animated: true) { _, _ in }
  }

  /**
   * The voice screen (D232): shown, or moved to another of its states while it is up. An audio app
   * may show it from iOS 27; on an older one JavaScript is told, and nothing is shown.
   */
  private func showVoice(_ next: CarVoice) {
    guard #available(iOS 27.0, *) else {
      send("voice:unavailable")
      return
    }
    // At most five states (CPVoiceControlTemplate); the first is the one shown until another is asked for.
    let states = Array(next.states.prefix(5))
    // Only a state the screen was made with can be shown.
    let asked = states.contains { $0.id == next.state } ? next.state : states.first?.id
    if let voice, voiceStates == next.states {
      if let asked { voice.activateVoiceControlState(withIdentifier: asked) }
      return
    }
    guard !states.isEmpty, let asked else { return }
    let template = CPVoiceControlTemplate(voiceControlStates: states.map { state in
      let image = state.symbol.flatMap { UIImage(systemName: $0, withConfiguration: UIImage.SymbolConfiguration(pointSize: 96, weight: .regular)) }
      return CPVoiceControlState(identifier: state.id, titleVariants: [state.title], image: image, repeats: true)
    })
    template.leadingNavigationBarButtons = [CPBarButton(title: next.cancel ?? "Cancel") { [weak self] _ in
      self?.dismiss()
      self?.send("voice:cancel")
    }]
    present(template) { [weak self] in
      guard let self else { return }
      self.voice = template
      self.voiceStates = next.states
      template.activateVoiceControlState(withIdentifier: asked)
      self.send("voice:shown")
    }
  }

  // MARK: CPNowPlayingTemplateObserver

  /** Now Playing's Up Next button (D232): the chapters, as a list over it. A chapter's tap is a row's, as in the tab. */
  public func nowPlayingTemplateUpNextButtonTapped(_ nowPlayingTemplate: CPNowPlayingTemplate) {
    guard let interface, upNextList == nil, let chapters = model.upNext else { return }
    let list = CPListTemplate(title: model.controls?.upNext ?? "Chapters", sections: chapterSections(chapters))
    upNextList = list
    interface.pushTemplate(list, animated: true) { [weak self] ok, _ in if !ok { self?.upNextList = nil } }
  }

  public func nowPlayingTemplateAlbumArtistButtonTapped(_ nowPlayingTemplate: CPNowPlayingTemplate) {}

  // MARK: CPInterfaceControllerDelegate

  /** The voice screen went away by something other than JavaScript (the car's own back button): it is told. */
  public func templateDidDisappear(_ aTemplate: CPTemplate, animated: Bool) {
    if aTemplate === voice {
      voice = nil
      send("voice:closed")
    }
    if aTemplate === menuList, let seq = menuSeq,
       interface?.templates.contains(where: { $0 === aTemplate }) == false {
      menuList = nil
      menuSeq = nil
      send("menu:closed:\(seq)")
    }
  }

  /** A book's cover, as the widgets keep it in the App Group (BookClubShared.setWidgetSnapshot). */
  private func cover(_ bookId: String) -> UIImage? {
    if let image = covers[bookId] { return image }
    guard let data = BookClubShared.widgetCover(bookId), let image = UIImage(data: data) else { return nil }
    covers[bookId] = image
    return image
  }
}

extension BookClubCarPlay: CPSessionConfigurationDelegate {
  public func sessionConfiguration(_ configuration: CPSessionConfiguration, limitedUserInterfacesChanged _: CPLimitableUserInterface) {
    let limit = CPListTemplate.maximumItemCount
    guard configuration === sessionConfiguration, limit != menuLimit,
          let list = menuList, let nav = model.nav, nav.seq == menuSeq else { return }
    // A car can change the list limit while the menu is visible. Repage without moving the stack.
    menuLimit = limit
    drawMenuPage(0, pages: nav.menuPages(limitedTo: limit), in: list)
  }
}
