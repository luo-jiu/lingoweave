import CoreGraphics
import Foundation
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

// Render the Dock tile once at master resolution before creating the ICNS sizes.
let input = URL(fileURLWithPath: CommandLine.arguments[1])
let output = URL(fileURLWithPath: CommandLine.arguments[2])
let size = 1024
let canvas = CGRect(x: 0, y: 0, width: size, height: size)
let tile = canvas.insetBy(dx: 100, dy: 100)
let mask = RoundedRectangle(cornerRadius: 180, style: .continuous).path(in: tile)

guard let source = CGImageSourceCreateWithURL(input as CFURL, nil),
      let artwork = CGImageSourceCreateImageAtIndex(source, 0, nil),
      let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
      let context = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8,
                              bytesPerRow: 0, space: colorSpace,
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
    throw CocoaError(.fileReadCorruptFile)
}
context.clear(canvas)
context.setShadow(offset: CGSize(width: 0, height: -5), blur: 9, color: CGColor(gray: 0, alpha: 0.18))
context.beginTransparencyLayer(auxiliaryInfo: nil)
context.addPath(mask.cgPath)
context.clip()
context.interpolationQuality = .high
context.draw(artwork, in: tile)
context.endTransparencyLayer()

guard let image = context.makeImage(),
      let destination = CGImageDestinationCreateWithURL(output as CFURL, UTType.png.identifier as CFString, 1, nil) else {
    throw CocoaError(.fileWriteUnknown)
}
CGImageDestinationAddImage(destination, image, nil)
guard CGImageDestinationFinalize(destination) else { throw CocoaError(.fileWriteUnknown) }
