import CarPlay
import UIKit

/** A monochrome label at the car's display scale (D351). */
enum CarPlayRateImage {
  /** The widest standard face that fits comes first; a fractional speed takes a narrower one before a smaller one. */
  private static let faces: [(size: CGFloat, width: UIFont.Width)] = [
    (15, .standard), (15, .condensed), (14, .condensed), (14, .compressed), (13, .compressed), (12, .compressed),
  ]

  static func make(_ text: String, scale: CGFloat = 2) -> UIImage {
    let size = CPNowPlayingButtonMaximumImageSize
    let fits = faces.lazy.map { label(text, $0.size, $0.width) }.first { $0.size().width <= size.width }
    let label = fits ?? label(text, faces.last!.size, faces.last!.width)
    let labelSize = label.size()
    // A label wider than every face allows is narrowed to fit instead of being cut off.
    let widthScale = min(1, size.width / max(1, labelSize.width))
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

  private static func label(_ text: String, _ size: CGFloat, _ width: UIFont.Width) -> NSAttributedString {
    NSAttributedString(string: text, attributes: [
      .font: UIFont.systemFont(ofSize: size, weight: .bold, width: width),
      .foregroundColor: UIColor.black,
    ])
  }
}
