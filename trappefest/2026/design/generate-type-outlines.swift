import Foundation
import CoreText
import CoreGraphics

let designDirectory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let outputURL = designDirectory.appendingPathComponent("tshirt-back-type-outlines.svg")

func loadFont(_ filename: String, size: CGFloat) -> CTFont {
    let url = designDirectory.appendingPathComponent("fonts").appendingPathComponent(filename)
    guard let provider = CGDataProvider(url: url as CFURL),
          let graphicsFont = CGFont(provider) else {
        fatalError("Could not load font at \(url.path)")
    }
    return CTFontCreateWithGraphicsFont(graphicsFont, size, nil, nil)
}

func number(_ value: CGFloat) -> String {
    String(format: "%.2f", Double(value))
}

func pathData(_ path: CGPath, transform: CGAffineTransform) -> String {
    var mutableTransform = transform
    guard let transformed = path.copy(using: &mutableTransform) else { return "" }
    var result = ""
    transformed.applyWithBlock { elementPointer in
        let element = elementPointer.pointee
        switch element.type {
        case .moveToPoint:
            result += "M\(number(element.points[0].x)) \(number(element.points[0].y))"
        case .addLineToPoint:
            result += "L\(number(element.points[0].x)) \(number(element.points[0].y))"
        case .addQuadCurveToPoint:
            result += "Q\(number(element.points[0].x)) \(number(element.points[0].y)) \(number(element.points[1].x)) \(number(element.points[1].y))"
        case .addCurveToPoint:
            result += "C\(number(element.points[0].x)) \(number(element.points[0].y)) \(number(element.points[1].x)) \(number(element.points[1].y)) \(number(element.points[2].x)) \(number(element.points[2].y))"
        case .closeSubpath:
            result += "Z"
        @unknown default:
            break
        }
    }
    return result
}

func escape(_ value: String) -> String {
    value
        .replacingOccurrences(of: "&", with: "&amp;")
        .replacingOccurrences(of: "\"", with: "&quot;")
        .replacingOccurrences(of: "<", with: "&lt;")
        .replacingOccurrences(of: ">", with: "&gt;")
}

func outlinedText(
    _ text: String,
    font: CTFont,
    centerX: CGFloat = 561,
    baselineY: CGFloat,
    fill: String,
    tracking: CGFloat = 0
) -> String {
    let attributes: [NSAttributedString.Key: Any] = [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTKernAttributeName as String): tracking
    ]
    let attributed = NSAttributedString(string: text, attributes: attributes)
    let line = CTLineCreateWithAttributedString(attributed)
    let width = CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
    let originX = centerX - width / 2
    var combined = ""

    for case let run as CTRun in CTLineGetGlyphRuns(line) as NSArray {
        let count = CTRunGetGlyphCount(run)
        var glyphs = Array(repeating: CGGlyph(), count: count)
        var positions = Array(repeating: CGPoint.zero, count: count)
        CTRunGetGlyphs(run, CFRange(location: 0, length: 0), &glyphs)
        CTRunGetPositions(run, CFRange(location: 0, length: 0), &positions)

        for index in 0..<count {
            guard let glyphPath = CTFontCreatePathForGlyph(font, glyphs[index], nil) else { continue }
            let transform = CGAffineTransform(
                a: 1,
                b: 0,
                c: 0,
                d: -1,
                tx: originX + positions[index].x,
                ty: baselineY - positions[index].y
            )
            combined += pathData(glyphPath, transform: transform)
        }
    }

    return "  <path aria-label=\"\(escape(text))\" fill=\"\(fill)\" d=\"\(combined)\"/>\n"
}

let ultra76 = loadFont("Ultra-Regular.ttf", size: 76)
let archivo43 = loadFont("ArchivoNarrow-SemiBold.ttf", size: 43)
let archivo24 = loadFont("ArchivoNarrow-SemiBold.ttf", size: 24)
let archivo22 = loadFont("ArchivoNarrow-SemiBold.ttf", size: 22)
let archivo20 = loadFont("ArchivoNarrow-SemiBold.ttf", size: 20)

let ink = "#4a2c21"
let accent = "#a4502b"

var svg = """
<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1122" height="1402" viewBox="0 0 1122 1402" role="img" aria-label="Trappefest VII lineup typography">
  <g fill="none" stroke="\(accent)" stroke-width="3">
    <path d="M328 405H462M660 405H794"/>
    <path d="M300 687H500M622 687H822"/>
    <path d="M300 862H500M622 862H822"/>
  </g>
  <g fill="none" stroke="\(accent)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
    <path d="M551 670L571 705M571 670L551 705M551 705H571"/>
    <path d="M551 845L571 880M571 845L551 880M551 880H571"/>
  </g>

"""

svg += outlinedText("TRAPPEFEST", font: ultra76, baselineY: 324, fill: ink, tracking: 1.5)
svg += outlinedText("VII · CAMP RIVERBEND · NYE 2026", font: archivo24, baselineY: 369, fill: accent, tracking: 6.5)
svg += outlinedText("LINE-UP", font: archivo22, baselineY: 413, fill: accent, tracking: 7)

let names: [(String, CGFloat)] = [
    ("DJ CHATON · CHAGASSES", 478),
    ("DJ MOUTHPIECE · DUTCHTRASH", 533),
    ("BASS EM BASSY · CROXYTOCIN", 588),
    ("COSMOCAT", 643),
    ("BILTONG BARON · MAXIMOUSSE 51", 763),
    ("SEROTONIN · HUCKLEBERRY BASS", 818),
    ("DJ HURRIKANE · MADAME TRAPPE", 938),
    ("DESERT STAR · MIKILUV", 993),
    ("GAIANE LA GITANE · CRÈCHEENDO", 1048)
]

for (name, baseline) in names {
    svg += outlinedText(name, font: archivo43, baselineY: baseline, fill: ink, tracking: 0.4)
}

svg += outlinedText("SEVENTH EDITION · EST. 2020", font: archivo20, baselineY: 1102, fill: ink, tracking: 6)
svg += "</svg>\n"

try svg.write(to: outputURL, atomically: true, encoding: .utf8)
print(outputURL.path)
