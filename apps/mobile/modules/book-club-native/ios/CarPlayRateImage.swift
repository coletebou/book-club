import CarPlay
import UIKit

/** A monochrome label at the car's display scale (D351). */
enum CarPlayRateImage {
  static func make(_ text: String, scale: CGFloat = 2) -> UIImage {
    let size = CPNowPlayingButtonMaximumImageSize
    let label = NSAttributedString(string: text, attributes: [
      .font: UIFont.monospacedDigitSystemFont(ofSize: 12, weight: .semibold),
      .foregroundColor: UIColor.black,
    ])
    let labelSize = label.size()
    // Keep the glyph height on fractional speeds while fitting their wider label in one line.
    let widthScale = min(1, (size.width - 1) / max(1, labelSize.width))
    let format = UIGraphicsImageRendererFormat()
    format.scale = scale
    let image = UIGraphicsImageRenderer(size: size, format: format).image { renderer in
      let context = renderer.cgContext
      context.translateBy(x: (size.width - labelSize.width * widthScale) / 2, y: (size.height - labelSize.height) / 2)
      context.scaleBy(x: widthScale, y: 1)
      label.draw(at: .zero)
    }
    return image.withRenderingMode(.alwaysTemplate)
  }
}
