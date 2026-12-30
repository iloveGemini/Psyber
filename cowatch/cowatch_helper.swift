import Cocoa
import Vision
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import ApplicationServices
import CoreMedia
import CoreVideo
import VideoToolbox
import AVFoundation
#if canImport(ScreenCaptureKit)
import ScreenCaptureKit
#endif

// 优酷 / 视频窗口 原生抓取 + Apple Vision OCR + 人脸智能抠图 + 顶栏角色小抄动态多格分镜拼图助手
// 用法:
//   1. ./cowatch_helper [输出单帧路径.jpg]
//      -> 自动查找视频窗口、截取画面并执行 OCR，输出 JSON
//   2. ./cowatch_helper --ocr-only <已有图片路径>
//      -> 仅对已有图片执行 OCR，输出 JSON
//   3. ./cowatch_helper --crop-face <输入图片路径> <输出头像路径.jpg> [largest|left|right|center]
//      -> 使用 Vision VNDetectFaceRectanglesRequest 自动检测人脸并外扩包含发髻/衣领，裁成 220x220 头像
//   4. ./cowatch_helper --make-grid <输出分镜图路径.jpg> <图1> <标签1> ... [--cast <头像1> <角色名1> <头像2> <角色名2> ...]
//      -> 将最多 9 张关键帧按 1×1 / 2×1 / 2×2 / 3×2 / 3×3 自适应拼成分镜图（单格保持 480×270）；若附带 --cast，则在顶部自动拼接角色定妆参考栏（110px / 126px）

func jsonExit(_ dict: [String: Any]) -> Never {
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: [.prettyPrinted]),
       let str = String(data: data, encoding: .utf8) {
        print(str)
    } else {
        print("{\"error\": \"JSON 序列化失败\"}")
    }
    exit(0)
}

func saveCGImageAsJPEG(_ cgImg: CGImage, to outPath: String, quality: Double = 0.85) -> Bool {
    let outUrl = URL(fileURLWithPath: outPath) as CFURL
    guard let dest = CGImageDestinationCreateWithURL(outUrl, UTType.jpeg.identifier as CFString, 1, nil) else {
        return false
    }
    let props: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
    CGImageDestinationAddImage(dest, cgImg, props as CFDictionary)
    return CGImageDestinationFinalize(dest)
}

func saveCGImageAsJPEGAtomic(_ cgImg: CGImage, to outPath: String, quality: Double = 0.85) -> Bool {
    let tmpPath = "\(outPath).tmp.\(ProcessInfo.processInfo.processIdentifier)"
    guard saveCGImageAsJPEG(cgImg, to: tmpPath, quality: quality) else {
        try? FileManager.default.removeItem(atPath: tmpPath)
        return false
    }
    if rename(tmpPath, outPath) == 0 {
        return true
    }
    try? FileManager.default.removeItem(atPath: tmpPath)
    return saveCGImageAsJPEG(cgImg, to: outPath, quality: quality)
}

func printCompactJSON(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
       let str = String(data: data, encoding: .utf8) {
        print(str)
    } else {
        print("{\"error\":\"JSON serialization failed\"}")
    }
    fflush(stdout)
}

func cropFaceCGImage(from cgImg: CGImage, box: CGRect) -> CGImage? {
    let imgW = CGFloat(cgImg.width)
    let imgH = CGFloat(cgImg.height)
    let faceW = box.width * imgW
    let faceH = box.height * imgH
    let faceCenterX = (box.minX + box.width / 2.0) * imgW
    let faceTopY = (1.0 - box.maxY) * imgH
    let faceCenterY = faceTopY + faceH / 2.0

    // 外扩：为了包含古装发髻/头饰和一点衣领，取人脸长边的 2.15 倍作为正方形边长，中心略微上移
    let side = max(faceW, faceH) * 2.15
    let clampedSide = min(side, min(imgW, imgH))
    let originX = max(0, min(faceCenterX - clampedSide / 2.0, imgW - clampedSide))
    let originY = max(0, min((faceCenterY - faceH * 0.12) - clampedSide / 2.0, imgH - clampedSide))
    let cropRect = CGRect(x: originX, y: originY, width: clampedSide, height: clampedSide)
    return cgImg.cropping(to: cropRect)
}

func cropCharacterAvatar(inPath: String, outPath: String, strategy: String = "largest") -> [String: Any] {
    let url = URL(fileURLWithPath: inPath)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let cgImg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        return ["success": false, "error": "无法读取源图片: \(inPath)"]
    }

    let imgW = CGFloat(cgImg.width)
    let imgH = CGFloat(cgImg.height)

    let req = VNDetectFaceRectanglesRequest()
    let handler = VNImageRequestHandler(cgImage: cgImg, options: [:])
    try? handler.perform([req])

    let faces = req.results ?? []
    var chosenBox: CGRect? = nil

    if !faces.isEmpty && strategy != "center" {
        if strategy == "left" {
            chosenBox = faces.min(by: { $0.boundingBox.minX < $1.boundingBox.minX })?.boundingBox
        } else if strategy == "right" {
            chosenBox = faces.max(by: { $0.boundingBox.maxX < $1.boundingBox.maxX })?.boundingBox
        } else {
            // 默认取面积最大的人脸
            chosenBox = faces.max(by: {
                ($0.boundingBox.width * $0.boundingBox.height) < ($1.boundingBox.width * $1.boundingBox.height)
            })?.boundingBox
        }
    }

    // 计算像素裁剪框（CGImage 原点在左上角，而 Vision boundingBox 原点在左下角）
    var usedFaceDetection = false
    let croppedOpt: CGImage?
    if let box = chosenBox {
        usedFaceDetection = true
        croppedOpt = cropFaceCGImage(from: cgImg, box: box)
    } else {
        // 兜底：取画面偏上方中心的正方形区域
        let side = min(imgW, imgH) * 0.65
        let originX = (imgW - side) / 2.0
        let originY = max(0, (imgH - side) * 0.35)
        croppedOpt = cgImg.cropping(to: CGRect(x: originX, y: originY, width: side, height: side))
    }

    guard let cropped = croppedOpt else {
        return ["success": false, "error": "裁剪图片失败"]
    }

    // 缩放到统一的 220x220 头像尺寸
    let avatarSize = 220
    guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(
              data: nil,
              width: avatarSize,
              height: avatarSize,
              bitsPerComponent: 8,
              bytesPerRow: 0,
              space: colorSpace,
              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else {
        return ["success": false, "error": "创建头像画布失败"]
    }

    ctx.interpolationQuality = .high
    ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: avatarSize, height: avatarSize))

    guard let finalAvatar = ctx.makeImage(),
          saveCGImageAsJPEG(finalAvatar, to: outPath, quality: 0.88) else {
        return ["success": false, "error": "保存头像文件失败: \(outPath)"]
    }

    return [
        "success": true,
        "avatar_path": outPath,
        "faces_detected": faces.count,
        "used_face_detection": usedFaceDetection,
        "strategy": strategy
    ]
}

private struct CastLabelLayout {
    let lines: [String]
    let fontSize: CGFloat
}

private func castLabelAttrs(fontSize: CGFloat) -> [NSAttributedString.Key: Any] {
    return [
        .font: NSFont.systemFont(ofSize: fontSize, weight: .semibold),
        .foregroundColor: NSColor.white
    ]
}

private func measureCastLabelWidth(_ text: String, fontSize: CGFloat) -> CGFloat {
    return NSAttributedString(string: text, attributes: castLabelAttrs(fontSize: fontSize)).size().width
}

private func truncateCastLineToWidth(_ text: String, fontSize: CGFloat, maxWidth: CGFloat) -> String {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || measureCastLabelWidth(trimmed, fontSize: fontSize) <= maxWidth {
        return trimmed
    }
    let ellipsis = "…"
    var chars = Array(trimmed)
    while chars.count > 1 {
        chars.removeLast()
        let candidate = String(chars).trimmingCharacters(in: .whitespacesAndNewlines) + ellipsis
        if measureCastLabelWidth(candidate, fontSize: fontSize) <= maxWidth {
            return candidate
        }
    }
    return String(chars.first ?? "…")
}

private func splitCastLabelIntoTwoLines(_ text: String, fontSize: CGFloat, maxWidth: CGFloat) -> (String, String)? {
    let chars = Array(text)
    if chars.count < 2 { return nil }

    // 优先在自然分隔符处断行（空格、斜杠、中点、连字符、左括号前），选两行宽度最均衡的拆法
    let breakAfter: Set<Character> = [" ", "/", "·", "-", "－", "—", "・"]
    let breakBefore: Set<Character> = ["(", "（"]
    var bestNatural: (line1: String, line2: String, diff: CGFloat)? = nil

    for idx in 1..<chars.count {
        let prev = chars[idx - 1]
        let cur = chars[idx]
        if !breakAfter.contains(prev) && !breakBefore.contains(cur) { continue }

        let l1 = String(chars[0..<idx]).trimmingCharacters(in: .whitespacesAndNewlines)
        let l2 = String(chars[idx..<chars.count]).trimmingCharacters(in: .whitespacesAndNewlines)
        if l1.isEmpty || l2.isEmpty { continue }

        let w1 = measureCastLabelWidth(l1, fontSize: fontSize)
        let w2 = measureCastLabelWidth(l2, fontSize: fontSize)
        if w1 <= maxWidth && w2 <= maxWidth {
            let diff = abs(w1 - w2)
            if bestNatural == nil || diff < bestNatural!.diff {
                bestNatural = (l1, l2, diff)
            }
        }
    }
    if let hit = bestNatural {
        return (hit.line1, hit.line2)
    }

    // 无自然分隔符（如长中文名/无空格串）：尽量均衡拆成两行，且两行都不超宽
    var bestChar: (line1: String, line2: String, diff: CGFloat)? = nil
    for idx in 1..<chars.count {
        let l1 = String(chars[0..<idx]).trimmingCharacters(in: .whitespacesAndNewlines)
        let l2 = String(chars[idx..<chars.count]).trimmingCharacters(in: .whitespacesAndNewlines)
        if l1.isEmpty || l2.isEmpty { continue }

        let w1 = measureCastLabelWidth(l1, fontSize: fontSize)
        if w1 > maxWidth { break }
        let w2 = measureCastLabelWidth(l2, fontSize: fontSize)
        if w2 <= maxWidth {
            let diff = abs(w1 - w2)
            if bestChar == nil || diff < bestChar!.diff {
                bestChar = (l1, l2, diff)
            }
        }
    }
    if let hit = bestChar {
        return (hit.line1, hit.line2)
    }
    return nil
}

/// 按每格实际可用像素宽度自适应排版角色名：先单行微缩字号，超宽再自然折成两行，仅极端超长才末尾省略
private func layoutCastLabel(_ rawName: String, maxWidth: CGFloat) -> CastLabelLayout {
    let text = rawName
        .replacingOccurrences(of: "\n", with: " ")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    if text.isEmpty {
        return CastLabelLayout(lines: [""], fontSize: 11.0)
    }

    for size in [11.0, 10.5, 10.0, 9.5] as [CGFloat] {
        if measureCastLabelWidth(text, fontSize: size) <= maxWidth {
            return CastLabelLayout(lines: [text], fontSize: size)
        }
    }

    for size in [10.5, 10.0, 9.5, 9.0] as [CGFloat] {
        if let (l1, l2) = splitCastLabelIntoTwoLines(text, fontSize: size, maxWidth: maxWidth) {
            return CastLabelLayout(lines: [l1, l2], fontSize: size)
        }
    }

    let fallbackSize: CGFloat = 9.0
    let chars = Array(text)
    var splitIdx = 1
    var lastNaturalIdx: Int? = nil
    let breakAfter: Set<Character> = [" ", "/", "·", "-", "－", "—", "・"]
    let breakBefore: Set<Character> = ["(", "（"]

    for idx in 1..<chars.count {
        let prefix = String(chars[0..<idx]).trimmingCharacters(in: .whitespacesAndNewlines)
        if measureCastLabelWidth(prefix, fontSize: fallbackSize) > maxWidth {
            break
        }
        splitIdx = idx
        if breakAfter.contains(chars[idx - 1]) || breakBefore.contains(chars[idx]) {
            lastNaturalIdx = idx
        }
    }
    if let nat = lastNaturalIdx {
        let natPrefix = String(chars[0..<nat]).trimmingCharacters(in: .whitespacesAndNewlines)
        if measureCastLabelWidth(natPrefix, fontSize: fallbackSize) >= maxWidth * 0.45 {
            splitIdx = nat
        }
    }
    let line1 = String(chars[0..<splitIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
    let rest = String(chars[splitIdx..<chars.count]).trimmingCharacters(in: .whitespacesAndNewlines)
    let line2 = truncateCastLineToWidth(rest, fontSize: fallbackSize, maxWidth: maxWidth)
    return CastLabelLayout(lines: line2.isEmpty ? [line1] : [line1, line2], fontSize: fallbackSize)
}

func makeGridImage(
    outPath: String,
    pairs: [(imgPath: String, label: String)],
    castList: [(avatarPath: String, name: String)]
) -> Bool {
    let items = Array(pairs.prefix(9))
    guard !items.isEmpty else { return false }

    // 动态多格布局：单格保持 480x270 黄金清晰度（1 帧单图自适应铺宽），1..9 帧按 1x1 / 2x1 / 2x2 / 3x2 / 3x3 紧凑拼图
    let hasCast = !castList.isEmpty
    let cols: Int
    let rows: Int
    let cellW: CGFloat
    let cellH: CGFloat
    switch items.count {
    case 1:
        cols = 1
        rows = 1
        cellW = hasCast ? 960 : 640
        cellH = hasCast ? 540 : 360
    case 2:
        cols = 2
        rows = 1
        cellW = 480
        cellH = 270
    case 3...4:
        cols = 2
        rows = 2
        cellW = 480
        cellH = 270
    case 5...6:
        cols = 3
        rows = 2
        cellW = 480
        cellH = 270
    default:
        cols = 3
        rows = 3
        cellW = 480
        cellH = 270
    }

    let gridW: Int = Int(cellW * CGFloat(cols))
    let gridBodyH: CGFloat = cellH * CGFloat(rows)
    let avatarSide: CGFloat = 72
    let startX: CGFloat = 135
    let stepX: CGFloat = 88
    let maxLabelW: CGFloat = stepX - 4 // 相邻两格保留 4px 间距，防长名碰撞
    let maxCastSlots = max(9, Int((CGFloat(gridW) - startX - 16) / stepX))

    let visibleCast = Array(castList.prefix(maxCastSlots))
    let labelLayouts = visibleCast.map { layoutCastLabel($0.name, maxWidth: maxLabelW) }
    let hasTwoLineLabel = labelLayouts.contains { $0.lines.count > 1 }
    let castBarH: CGFloat = visibleCast.isEmpty ? 0 : (hasTwoLineLabel ? 126 : 110)
    let totalH: Int = Int(gridBodyH + castBarH)

    guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(
              data: nil,
              width: gridW,
              height: totalH,
              bitsPerComponent: 8,
              bytesPerRow: 0,
              space: colorSpace,
              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else {
        return false
    }

    // 填充深色背景
    ctx.setFillColor(CGColor(red: 0.08, green: 0.08, blue: 0.08, alpha: 1.0))
    ctx.fill(CGRect(x: 0, y: 0, width: CGFloat(gridW), height: CGFloat(totalH)))

    let nsCtx = NSGraphicsContext(cgContext: ctx, flipped: false)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = nsCtx

    // 1. 绘制顶部角色定妆参考栏（如果有已登记的角色）
    if !visibleCast.isEmpty {
        let barY = gridBodyH
        let barRect = CGRect(x: 0, y: barY, width: CGFloat(gridW), height: castBarH)
        NSColor(calibratedRed: 0.11, green: 0.12, blue: 0.15, alpha: 1.0).setFill()
        barRect.fill()

        // 左侧标题说明（垂直居中）
        let titleFont = NSFont.systemFont(ofSize: 12, weight: .bold)
        let titleAttrs: [NSAttributedString.Key: Any] = [
            .font: titleFont,
            .foregroundColor: NSColor(calibratedWhite: 0.85, alpha: 1.0)
        ]
        let titleStr = NSAttributedString(string: "🎭 角色定妆栏\n(视觉防脸盲)", attributes: titleAttrs)
        let titleSize = titleStr.size()
        titleStr.draw(at: NSPoint(x: 14, y: barY + (castBarH - titleSize.height) / 2.0))

        let imgY = barY + (hasTwoLineLabel ? 40 : 26)

        for (idx, member) in visibleCast.enumerated() {
            let itemX = startX + CGFloat(idx) * stepX
            let imgRect = CGRect(x: itemX, y: imgY, width: avatarSide, height: avatarSide)

            let url = URL(fileURLWithPath: member.avatarPath)
            if let src = CGImageSourceCreateWithURL(url as CFURL, nil),
               let cgAvatar = CGImageSourceCreateImageAtIndex(src, 0, nil) {
                ctx.saveGState()
                let clipPath = CGPath(roundedRect: imgRect, cornerWidth: 8, cornerHeight: 8, transform: nil)
                ctx.addPath(clipPath)
                ctx.clip()
                ctx.interpolationQuality = .high
                ctx.draw(cgAvatar, in: imgRect)
                ctx.restoreGState()

                // 头像细金色边框
                let borderPath = NSBezierPath(roundedRect: imgRect, xRadius: 8, yRadius: 8)
                borderPath.lineWidth = 1.5
                NSColor(calibratedRed: 0.95, green: 0.78, blue: 0.35, alpha: 0.85).setStroke()
                borderPath.stroke()
            }

            // 角色名字标签：按实际像素宽度自适应字号与最多两行居中绘制
            let layout = labelLayouts[idx]
            let attrs = castLabelAttrs(fontSize: layout.fontSize)
            let slotMinX = itemX + (avatarSide - maxLabelW) / 2.0
            let lineStrs = layout.lines.map { NSAttributedString(string: $0, attributes: attrs) }
            let lineSizes = lineStrs.map { $0.size() }
            let lineSpacing: CGFloat = 1.0

            ctx.saveGState()
            ctx.clip(to: CGRect(x: slotMinX, y: barY, width: maxLabelW, height: imgY - barY))
            if lineStrs.count == 1 {
                let s = lineSizes[0]
                let x = max(slotMinX, itemX + (avatarSide - s.width) / 2.0)
                let y: CGFloat = hasTwoLineLabel
                    ? (imgY - 4 - s.height)
                    : (barY + 2 + max(0, (22 - s.height) / 2.0))
                lineStrs[0].draw(at: NSPoint(x: x, y: y))
            } else {
                let s0 = lineSizes[0]
                let s1 = lineSizes[1]
                let totalTextH = s0.height + lineSpacing + s1.height
                let topY = max(barY + 4 + totalTextH, imgY - 4)
                let y0 = topY - s0.height
                let y1 = y0 - lineSpacing - s1.height
                let x0 = max(slotMinX, itemX + (avatarSide - s0.width) / 2.0)
                let x1 = max(slotMinX, itemX + (avatarSide - s1.width) / 2.0)
                lineStrs[0].draw(at: NSPoint(x: x0, y: y0))
                lineStrs[1].draw(at: NSPoint(x: x1, y: y1))
            }
            ctx.restoreGState()
        }

        // 底部分隔线
        ctx.setStrokeColor(CGColor(red: 0.28, green: 0.30, blue: 0.36, alpha: 1.0))
        ctx.setLineWidth(1.5)
        ctx.move(to: CGPoint(x: 0, y: barY))
        ctx.addLine(to: CGPoint(x: CGFloat(gridW), y: barY))
        ctx.strokePath()
    }

    // 2. 绘制动态网格关键帧（CoreGraphics 原点在左下角，按行从上往下、列从左往右排列）
    for (idx, item) in items.enumerated() {
        let r = idx / cols
        let c = idx % cols
        let origin = CGPoint(x: CGFloat(c) * cellW, y: CGFloat(rows - 1 - r) * cellH)
        let cellRect = CGRect(x: origin.x, y: origin.y, width: cellW, height: cellH)

        let url = URL(fileURLWithPath: item.imgPath)
        if let src = CGImageSourceCreateWithURL(url as CFURL, nil),
           let cgImg = CGImageSourceCreateImageAtIndex(src, 0, nil) {
            ctx.saveGState()
            ctx.clip(to: cellRect)
            ctx.interpolationQuality = .high
            ctx.draw(cgImg, in: cellRect)
            ctx.restoreGState()
        }

        // 在每个格子的左上角绘制半透明黑底胶囊角标（如 "#1 00:02:10"）
        let badgeText = item.label
        let font = NSFont.monospacedSystemFont(ofSize: 13, weight: .bold)
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: NSColor.white
        ]
        let attrStr = NSAttributedString(string: badgeText, attributes: attrs)
        let textSize = attrStr.size()
        let padX: CGFloat = 8
        let padY: CGFloat = 4
        let badgeW = textSize.width + padX * 2
        let badgeH = textSize.height + padY * 2
        let badgeX = origin.x + 8
        let badgeY = origin.y + cellH - badgeH - 8

        let badgeRect = CGRect(x: badgeX, y: badgeY, width: badgeW, height: badgeH)
        let path = NSBezierPath(roundedRect: badgeRect, xRadius: 5, yRadius: 5)
        NSColor(calibratedWhite: 0.0, alpha: 0.75).setFill()
        path.fill()

        attrStr.draw(at: NSPoint(x: badgeX + padX, y: badgeY + padY))
    }

    // 绘制网格分割线 (2px)
    if cols > 1 || rows > 1 {
        ctx.setStrokeColor(CGColor(red: 0.15, green: 0.15, blue: 0.15, alpha: 1.0))
        ctx.setLineWidth(2.0)
        for c in 1..<cols {
            let x = CGFloat(c) * cellW
            ctx.move(to: CGPoint(x: x, y: 0))
            ctx.addLine(to: CGPoint(x: x, y: gridBodyH))
        }
        for r in 1..<rows {
            let y = CGFloat(r) * cellH
            ctx.move(to: CGPoint(x: 0, y: y))
            ctx.addLine(to: CGPoint(x: CGFloat(gridW), y: y))
        }
        ctx.strokePath()
    }

    NSGraphicsContext.restoreGraphicsState()

    guard let outCgImg = ctx.makeImage() else { return false }
    let jpegQuality: CGFloat = items.count >= 7 ? 0.78 : 0.80
    return saveCGImageAsJPEG(outCgImg, to: outPath, quality: jpegQuality)
}

let activeFeaturePrintRevision: Int = {
    if #available(macOS 14.0, *) {
        return 2
    }
    return 1
}()

func fpCacheKey(for absPath: String, mtime: TimeInterval, size: UInt64) -> String {
    let input = "v2_480_rev\(activeFeaturePrintRevision)|\(absPath)|\(Int64(mtime * 1_000_000))|\(size)"
    var h1: UInt64 = 14695981039346656037
    var h2: UInt64 = 5381
    for b in input.utf8 {
        h1 ^= UInt64(b)
        h1 = h1 &* 1099511628211
        h2 = ((h2 << 5) &+ h2) ^ UInt64(b)
    }
    return String(format: "%016llx%016llx", h1, h2)
}

func saveDownscaledJPEG(from srcPath: String, to outPath: String, maxSide: CGFloat = 480) -> Bool {
    let url = URL(fileURLWithPath: srcPath)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let thumb = downscaleImageSource(src, maxSide: maxSide) else {
        return false
    }
    return saveCGImageAsJPEG(thumb, to: outPath, quality: 0.85)
}

func downscaleImageSource(_ src: CGImageSource, maxSide: CGFloat = 480) -> CGImage? {
    if let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
       let pw = props[kCGImagePropertyPixelWidth] as? CGFloat,
       let ph = props[kCGImagePropertyPixelHeight] as? CGFloat,
       max(pw, ph) <= maxSide {
        return CGImageSourceCreateImageAtIndex(src, 0, nil)
    }
    let opts: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceThumbnailMaxPixelSize: Int(maxSide),
        kCGImageSourceCreateThumbnailWithTransform: true
    ]
    guard let thumb = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else {
        return nil
    }
    // 过一遍与 sips 一致的 480px JPEG 编解码，彻底消除原图与落盘关键帧之间的压缩纹理差异
    let mutableData = NSMutableData()
    if let dest = CGImageDestinationCreateWithData(mutableData, UTType.jpeg.identifier as CFString, 1, nil) {
        CGImageDestinationAddImage(dest, thumb, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        if CGImageDestinationFinalize(dest),
           let reSrc = CGImageSourceCreateWithData(mutableData, nil),
           let reImg = CGImageSourceCreateImageAtIndex(reSrc, 0, nil) {
            return reImg
        }
    }
    return thumb
}

func downscaleCGImage(_ cgImg: CGImage, maxSide: CGFloat = 480) -> CGImage? {
    let w = CGFloat(cgImg.width)
    let h = CGFloat(cgImg.height)
    if max(w, h) <= maxSide {
        return cgImg
    }
    let mutableData = NSMutableData()
    if let dest = CGImageDestinationCreateWithData(mutableData, UTType.jpeg.identifier as CFString, 1, nil) {
        CGImageDestinationAddImage(dest, cgImg, [kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary)
        if CGImageDestinationFinalize(dest),
           let src = CGImageSourceCreateWithData(mutableData, nil),
           let thumb = downscaleImageSource(src, maxSide: maxSide) {
            return thumb
        }
    }
    return cgImg
}

func computeFeaturePrint(for cgImg: CGImage) -> VNFeaturePrintObservation? {
    let req = VNGenerateImageFeaturePrintRequest()
    if #available(macOS 14.0, *) {
        req.revision = VNGenerateImageFeaturePrintRequestRevision2
    }
    try? VNImageRequestHandler(cgImage: cgImg, options: [:]).perform([req])
    return req.results?.first as? VNFeaturePrintObservation
}

func cropSceneContentForFeaturePrint(_ cgImg: CGImage) -> CGImage {
    let w = cgImg.width
    let h = cgImg.height
    guard w >= 120, h >= 120 else { return cgImg }
    // 裁去顶部标题/窗口栏（12%）、底部播放器控制条/黑边（16%）及左右极窄悬浮箭头（3%）
    let cropRect = CGRect(
        x: Int(Double(w) * 0.04),
        y: Int(Double(h) * 0.14),
        width: max(1, Int(Double(w) * 0.92)),
        height: max(1, Int(Double(h) * 0.69))
    )
    return cgImg.cropping(to: cropRect) ?? cgImg
}

func computeNormalizedFrameFeaturePrint(for cgImg: CGImage, maxSide: CGFloat = 480) -> VNFeaturePrintObservation? {
    let scaled = downscaleCGImage(cgImg, maxSide: maxSide) ?? cgImg
    return computeFeaturePrint(for: scaled)
}

var globalFpCache: [String: VNFeaturePrintObservation] = [:]

func computeFeaturePrint(atPath path: String, cache: inout [String: VNFeaturePrintObservation], maxSide: CGFloat = 0, cropSceneContent: Bool = false) -> VNFeaturePrintObservation? {
    guard !path.isEmpty else { return nil }
    let absPath = URL(fileURLWithPath: path).standardizedFileURL.path
    let fm = FileManager.default
    guard fm.fileExists(atPath: absPath) else { return nil }

    let sizeKey = maxSide > 0 ? "\(absPath)|\(Int(maxSide))" : absPath
    let baseKey = cropSceneContent ? "\(sizeKey)|scene_v3" : sizeKey
    var memKey = baseKey
    var cacheFileUrl: URL? = nil
    if let attrs = try? fm.attributesOfItem(atPath: absPath),
       let modDate = attrs[.modificationDate] as? Date,
       let fileSize = attrs[.size] as? NSNumber {
        let mtimeUs = Int64(modDate.timeIntervalSince1970 * 1_000_000)
        memKey = "\(baseKey)|\(mtimeUs)|\(fileSize.uint64Value)"
        if let hit = cache[memKey] {
            return hit
        }
        let cacheDir = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
            .appendingPathComponent("cowatch_fp_cache", isDirectory: true)
        try? fm.createDirectory(at: cacheDir, withIntermediateDirectories: true)
        let key = fpCacheKey(for: baseKey, mtime: modDate.timeIntervalSince1970, size: fileSize.uint64Value)
        let fUrl = cacheDir.appendingPathComponent("\(key).fp")
        cacheFileUrl = fUrl
        if let data = try? Data(contentsOf: fUrl),
           let obs = try? NSKeyedUnarchiver.unarchivedObject(ofClass: VNFeaturePrintObservation.self, from: data) {
            if cache.count > 120 { cache.removeAll(keepingCapacity: true) }
            cache[memKey] = obs
            return obs
        }
    } else if let hit = cache[memKey] {
        return hit
    }

    let url = URL(fileURLWithPath: absPath)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else {
        return nil
    }
    let targetImg: CGImage?
    if maxSide > 0 {
        targetImg = downscaleImageSource(src, maxSide: maxSide) ?? CGImageSourceCreateImageAtIndex(src, 0, nil)
    } else {
        targetImg = CGImageSourceCreateImageAtIndex(src, 0, nil)
    }
    guard let rawImg = targetImg else {
        return nil
    }
    let img = cropSceneContent ? cropSceneContentForFeaturePrint(rawImg) : rawImg
    guard let obs = computeFeaturePrint(for: img) else {
        return nil
    }
    cache[memKey] = obs

    if let fUrl = cacheFileUrl,
       let archived = try? NSKeyedArchiver.archivedData(withRootObject: obs, requiringSecureCoding: true) {
        try? archived.write(to: fUrl, options: .atomic)
        if Int.random(in: 0..<30) == 0 {
            let cacheDir = fUrl.deletingLastPathComponent()
            if let files = try? fm.contentsOfDirectory(at: cacheDir, includingPropertiesForKeys: [.contentModificationDateKey]),
               files.count > 160 {
                let sorted = files.sorted {
                    let d0 = (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                    let d1 = (try? $1.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                    return d0 > d1
                }
                for oldFile in sorted.dropFirst(120) {
                    try? fm.removeItem(at: oldFile)
                }
            }
        }
    }
    return obs
}

func detectContentMode(title: String, explicitMode: String = "auto") -> String {
    let m = explicitMode.lowercased()
    if m == "drama" || m == "variety" {
        return m
    }
    let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
    if t.isEmpty {
        return "drama"
    }
    let varietyPattern = "第\\s*\\d+\\s*期|第[一二三四五六七八九十百]+期|(?:^|\\s|\\(|（)(?:上|下)(?:篇|\\)|）)|先导[片篇]|首映[片篇]|超前营业|超前企划|加更|纯享|沉浸版|观察室|真人秀|好友团|团建|盛典|晚会|发布会|舞台|演唱会|脱口秀|访谈"
    if t.range(of: varietyPattern, options: [.regularExpression, .caseInsensitive]) != nil {
        return "variety"
    }
    return "drama"
}

func facePositionTag(_ box: CGRect) -> String {
    let midX = box.minX + box.width / 2.0
    if midX < 0.38 { return "左" }
    if midX > 0.62 { return "右" }
    return "中"
}

let sharedPauseKeywords = ["继续观看", "继续观肴", "已暂停", "点击继续播放"]
let sharedExactNoise: Set<String> = [
    "弹", "強弹", "張弹", "張", "张", "強", "强", "关", "开", "弹关", "弹开", "全屏", "倍速", "选集", "标清", "高清", "超清",
    "重播", "连播", "设置", "音量", "语言", "画中画", "退出全屏", "网页全屏", "智能", "1080P", "720P", "4K", "HDR",
    "只看TA", "只看Ta", "臻彩", "臻彩1080P", "升级SVIP", "升级VIP", "上一集", "下一集",
    "自动连播", "清晰度", "KAILAS", "KAILA", "KAILAE", "OBSBOT", "TAIL2", "YOU",
    "贴心", "暖暖的", "很贴心", "贴山", "含很贴山", "固浪贴山", "嗯厂首"
]
let sharedUiNoise = [
    "来发弹幕", "发弹幕", "弹幕", "帧享", "1080P", "720P", "480P", "4K", "标清", "高清", "超清", "蓝光",
    "臻彩", "只看Ta", "只看TA", "升级SVIP", "升级VIP",
    "倍速", "选集", "1.25X", "1.5X", "2.0X", "1.0X", "0.75X", "跳过片头", "跳过片尾",
    "音量:", "音量：", "点赞", "投币", "收藏", "分享", "追番", "追剧",
    "继续观看", "继续观肴", "广告", "跳过广告", "全屏观看", "更爽快", "了解详情",
    // 赞助商、角标、品牌广告与实物立牌口号
    "999", "299", "感冒灵", "怒冒灵", "冒灵", "三九", "冠名", "独家冠名", "特约", "特约赞助", "赞助", "合作伙伴",
    "联合呈现", "联合赞助", "首席", "总冠名", "鸣谢", "飞鹤", "启萃", "金领冠", "母源", "喂养出众",
    "乳源蛋白", "HMOs", "HMOS", "益生菌", "DHA", "安慕希", "特仑苏", "金典", "纯甄",
    "念慈菴", "胃泰", "养生堂", "独播", "单片付费", "AAINC", "JPAEN", "JFAENS", "VANN",
    "KAILAS", "KAILAE", "OBSBOT", "BSBOT", "寻影", "我不感冒", "感浪北",
    "贴山", "很贴山", "固浪贴", "含很贴", "暖暖的很贴心", "暖暖的 很贴心", "暖心时刻",
    "相逢有暖意", "后会皆友期", "后会皆友"
]
let sharedProgressRegex = try? NSRegularExpression(
    pattern: "(\\d{1,2}[:：]\\d{2}(?:[:：]\\d{2})?)\\s*(?:[/|｜\\\\Il]\\s*|\\s+1?)(\\d{1,2}[:：]\\d{2}(?:[:：]\\d{2})?)"
)
let sharedTitleNoiseRegex = try? NSRegularExpression(
    pattern: "^(?:\\d+(?:\\.\\d+)?\\s*(?:分钟|秒|集全|%|P|K|X)|\\d+\\s*(?:小时\\s*\\d+\\s*分(?:钟)?|分\\s*\\d+\\s*秒)|(?:还剩|剩余|跳过|点击|查看全部|继续观看).*|\\d{1,2}[:：]\\d{2}(?:[:：]\\d{2})?)$",
    options: [.caseInsensitive]
)

func isSharedSubtitleNoise(_ text: String) -> Bool {
    if sharedExactNoise.contains(text.uppercased()) || sharedExactNoise.contains(text) {
        return true
    }
    return sharedUiNoise.contains { text.localizedCaseInsensitiveContains($0) }
}

// 过滤综艺字幕条边缘的英文装饰小字（如 DIVAS HIT / THE ROAD 及其 OCR 畸变）与纯符号残片，同时保留正常首字母大写的英文人名（如 Sergio）
func isSharedVarietyBannerOrnament(_ text: String) -> Bool {
    let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if t.isEmpty { return true }
    let hasHan = t.range(of: "\\p{Han}", options: .regularExpression) != nil
    if !hasHan {
        if t.range(of: "(?i)(?:D[MIANU][AEI]{1,2}S|UAS)\\s*[HFE]I?T+|(?:T?H?I?E)\\s*R?O[AN]D|TE\\s*HOAD", options: .regularExpression) != nil {
            return true
        }
        if t.range(of: "^[A-Z0-9\\s\\-•·▪◆▶►▷∞×⑥*]+$", options: .regularExpression) != nil && t.count <= 16 {
            return true
        }
        if t.range(of: "[A-Za-z]{3,}", options: .regularExpression) == nil {
            return true
        }
    }
    return false
}

func normalizeSubtitleLang(_ raw: String?) -> String {
    switch (raw ?? "auto").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "zh", "zh-only", "cn", "chinese":
        return "zh"
    case "all", "bilingual", "raw":
        return "all"
    default:
        return "auto"
    }
}

func containsHan(_ text: String) -> Bool {
    return text.range(of: "\\p{Han}", options: .regularExpression) != nil
}

func isSubstantialNonCjkText(_ text: String) -> Bool {
    guard !containsHan(text) else { return false }
    let words = text.components(separatedBy: CharacterSet.letters.inverted).filter { $0.count >= 2 }
    if words.count >= 2 { return true }
    let letterCount = text.unicodeScalars.filter { CharacterSet.letters.contains($0) }.count
    return letterCount >= 5
}

func filterSubtitlesByLang(_ lines: [String], subtitleLang: String) -> (filtered: [String], bilingualDetected: Bool) {
    let mode = normalizeSubtitleLang(subtitleLang)
    let hasCjk = lines.contains { containsHan($0) }
    let hasLatin = lines.contains { isSubstantialNonCjkText($0) }
    let bilingualDetected = hasCjk && hasLatin

    if mode == "zh" {
        return (lines.filter { containsHan($0) }, bilingualDetected)
    }
    if mode == "auto" && hasCjk {
        return (lines.filter { containsHan($0) }, bilingualDetected)
    }
    return (lines, bilingualDetected)
}

private func strippedSubtitleCoreLength(_ text: String) -> Int {
    let stripped = text.replacingOccurrences(
        of: "[\\s\\p{P}\\p{S}]+",
        with: "",
        options: .regularExpression
    )
    return stripped.count
}

private func isLeadingDashDialogue(_ text: String) -> Bool {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.hasPrefix("-") || trimmed.hasPrefix("—") || trimmed.hasPrefix("–")
}

/// 判定 OCR 文本框在像素坐标系下是否明显倾斜或倒置。
/// 影视剧正片字幕均为后期水平叠字（基线倾角接近 0°），倾斜手机屏幕/纸张/地面喷字通常 >= 10°。
private func isTiltedSubtitleObservation(
    _ obs: VNRecognizedTextObservation,
    imageWidth: Double,
    imageHeight: Double,
    maxAngleDeg: Double = 6.0
) -> Bool {
    let bl = obs.bottomLeft
    let br = obs.bottomRight
    let dx = Double(br.x - bl.x) * imageWidth
    let dy = Double(br.y - bl.y) * imageHeight
    // 过窄单字框易受像素取整影响产生伪斜率，仅对足够宽的横排文本框判定倾角
    guard abs(dx) >= 32.0 else { return false }
    if dx < 0 { return true }
    let angleDeg = abs(atan2(dy, dx) * 180.0 / .pi)
    return angleDeg > maxAngleDeg
}

/// 影视剧模式下过滤混入字幕区的孤立低置信度非字幕杂物框（如校服胸徽、地面喷字残片），
/// 同时保留正常双行字幕、双语字幕、同基线分段对白与居中短台词。
private func filterDramaSubtitleItems<T>(
    _ items: [T],
    videoBottomY: Double,
    videoH: Double,
    extract: (T) -> (text: String, x: Double, y: Double, w: Double, h: Double, conf: Double),
    sameLine: (T, T) -> Bool
) -> [T] {
    guard !items.isEmpty else { return [] }
    let safeVideoH = max(0.28, videoH)
    let metas = items.map(extract)

    var anchorIdx = 0
    var bestScore = -1e9
    for (idx, m) in metas.enumerated() {
        let coreLen = strippedSubtitleCoreLength(m.text)
        let relY = (m.y - videoBottomY) / safeVideoH
        let midX = m.x + m.w / 2.0
        let centerErr = abs(midX - 0.50)
        let lenScore = min(14.0, Double(coreLen)) * 1.4
        let centerScore = (1.0 - min(1.0, centerErr * 3.0)) * 5.0
        let lowScore = (1.0 - min(1.0, max(0.0, relY) * 3.0)) * 3.0
        let confScore = m.conf * 2.5
        let score = lenScore + centerScore + lowScore + confScore
        if score > bestScore {
            bestScore = score
            anchorIdx = idx
        }
    }

    let anchorItem = items[anchorIdx]
    let anchor = metas[anchorIdx]
    let anchorCoreLen = strippedSubtitleCoreLength(anchor.text)
    let anchorMidX = anchor.x + anchor.w / 2.0
    let anchorRelY = (anchor.y - videoBottomY) / safeVideoH
    let anchorMaxY = anchor.y + anchor.h

    // 情形 1：无明显居中主字幕行（例如空镜里只误识出胸徽或地面喷字），仅剔除偏高/偏边且短小或极低置信度的孤立框
    if items.count == 1 || (anchorCoreLen <= 2 && abs(anchorMidX - 0.50) > 0.14) {
        return zip(items, metas).compactMap { item, m in
            let coreLen = strippedSubtitleCoreLength(m.text)
            let relY = (m.y - videoBottomY) / safeVideoH
            let midX = m.x + m.w / 2.0
            let centerErr = abs(midX - 0.50)
            if coreLen <= 3 {
                if relY > 0.15 && (centerErr > 0.14 || m.conf <= 0.45) {
                    return nil
                }
                if centerErr > 0.18 && m.conf <= 0.55 {
                    return nil
                }
                if coreLen <= 1 && !isSubstantialNonCjkText(m.text) && m.h > 0.080 && m.conf <= 0.50 {
                    return nil
                }
                if m.conf <= 0.35 && (relY > 0.13 || centerErr > 0.12) {
                    return nil
                }
            } else if relY > 0.16 && m.conf <= 0.35 && centerErr > 0.10 {
                return nil
            }
            return item
        }
    }

    // 情形 2：已有明确居中主字幕行时，剔除位置脱节或把居中度明显拉偏的孤立杂物框
    let sameLineIndices = items.indices.filter { sameLine(items[$0], anchorItem) }
    var kept: [T] = []
    for (idx, item) in items.enumerated() {
        if idx == anchorIdx {
            kept.append(item)
            continue
        }
        let m = metas[idx]
        let coreLen = strippedSubtitleCoreLength(m.text)
        let midX = m.x + m.w / 2.0
        let centerErr = abs(midX - 0.50)
        let relY = (m.y - videoBottomY) / safeVideoH

        if sameLine(item, anchorItem) {
            if coreLen <= 1 && containsHan(m.text) && !isLeadingDashDialogue(m.text) {
                let others = sameLineIndices.filter { $0 != idx }
                if !others.isEmpty {
                    let otherMinX = others.map { metas[$0].x }.min()!
                    let otherMaxX = others.map { metas[$0].x + metas[$0].w }.max()!
                    let gap = max(otherMinX - (m.x + m.w), m.x - otherMaxX)
                    let minGap = max(0.035, anchor.h * 0.75)
                    let otherCenterErr = abs((otherMinX + otherMaxX) / 2.0 - 0.50)
                    let combinedMinX = min(otherMinX, m.x)
                    let combinedMaxX = max(otherMaxX, m.x + m.w)
                    let combinedCenterErr = abs((combinedMinX + combinedMaxX) / 2.0 - 0.50)
                    let badScale = m.h > anchor.h * 1.35 || m.h < anchor.h * 0.65
                    if gap >= minGap && combinedCenterErr > otherCenterErr + 0.025 && (m.conf <= 0.55 || badScale) {
                        continue
                    }
                }
            }
            kept.append(item)
            continue
        }

        let maxY = m.y + m.h
        let gapY = max(m.y - anchorMaxY, anchor.y - maxY)
        let maxLineGap = max(0.038, anchor.h * 0.85)
        let badScale = m.h > anchor.h * 1.45 || m.h < anchor.h * 0.55

        if gapY > maxLineGap {
            let isAboveAnchor = m.y > anchorMaxY
            let looksLikeSubtitle = coreLen >= 3 && centerErr <= 0.12 && !badScale && m.conf >= 0.50
            if isAboveAnchor && (!looksLikeSubtitle || gapY > maxLineGap * 1.8) {
                continue
            }
            if !isAboveAnchor && (!looksLikeSubtitle || gapY > maxLineGap * 2.2) {
                continue
            }
        }
        if coreLen <= 2 && centerErr > 0.14 {
            continue
        }
        if coreLen <= 2 && (m.conf <= 0.45 || badScale) && centerErr > 0.08 {
            continue
        }
        if badScale && centerErr > 0.12 && relY > max(anchorRelY, 0.10) {
            continue
        }
        kept.append(item)
    }

    return kept
}

func upscaleCGImage(_ img: CGImage, scale: Int = 2) -> CGImage? {
    let nw = img.width * scale
    let nh = img.height * scale
    guard nw > 0, nh > 0,
          let srgb = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(
              data: nil,
              width: nw,
              height: nh,
              bitsPerComponent: 8,
              bytesPerRow: nw * 4,
              space: srgb,
              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else {
        return nil
    }
    ctx.interpolationQuality = .high
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: nw, height: nh))
    return ctx.makeImage()
}

/// 检测上下纯黑信箱边（letterbox），返回有效视频画面在 Vision 坐标系（y=0 为底、y=1 为顶）中的纵向范围 `(bottomY, topY)`。
/// 无明显上下黑边或全黑转场帧时回退为 `(0.0, 1.0)`，保证普通满屏窗口行为不变。
func detectActiveVideoVerticalBounds(in cgImage: CGImage) -> (bottomY: Double, topY: Double) {
    let w = cgImage.width
    let h = cgImage.height
    guard w >= 120, h >= 120 else { return (0.0, 1.0) }
    let sampleW = 64
    let sampleH = min(h, 180)
    guard let srgb = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(
              data: nil,
              width: sampleW,
              height: sampleH,
              bitsPerComponent: 8,
              bytesPerRow: sampleW * 4,
              space: srgb,
              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else {
        return (0.0, 1.0)
    }
    ctx.interpolationQuality = .low
    ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: sampleW, height: sampleH))
    guard let raw = ctx.data else { return (0.0, 1.0) }
    let ptr = raw.bindMemory(to: UInt8.self, capacity: sampleW * sampleH * 4)

    let xStart = max(0, Int(Double(sampleW) * 0.10))
    let xEnd = min(sampleW, Int(Double(sampleW) * 0.90))
    let xCount = max(1, xEnd - xStart)

    var isBlack = [Bool](repeating: false, count: sampleH)
    for vy in 0..<sampleH {
        let row = sampleH - 1 - vy
        var dark = 0
        for x in xStart..<xEnd {
            let off = (row * sampleW + x) * 4
            if ptr[off] <= 16 && ptr[off + 1] <= 16 && ptr[off + 2] <= 16 {
                dark += 1
            }
        }
        isBlack[vy] = (Double(dark) / Double(xCount)) >= 0.96
    }

    var spans: [(start: Double, end: Double)] = []
    var sIdx: Int? = nil
    for vy in 0..<sampleH {
        if isBlack[vy] {
            if sIdx == nil { sIdx = vy }
        } else if let s = sIdx {
            let st = Double(s) / Double(sampleH)
            let en = Double(vy) / Double(sampleH)
            if en - st >= 0.035 {
                spans.append((st, en))
            }
            sIdx = nil
        }
    }
    if let s = sIdx {
        let st = Double(s) / Double(sampleH)
        if 1.0 - st >= 0.035 {
            spans.append((st, 1.0))
        }
    }

    // 底部黑边允许下方存在播放器控制条/进度条（起点 <= 0.20）；顶部黑边允许上方存在标题栏/浏览器栏（终点 >= 0.80）
    let bottomSpan = spans
        .filter { $0.start <= 0.20 && $0.end <= 0.45 && ($0.end - $0.start) >= 0.035 }
        .max(by: { $0.end < $1.end })
    let topSpan = spans
        .filter { $0.end >= 0.80 && $0.start >= 0.55 && ($0.end - $0.start) >= 0.035 }
        .min(by: { $0.start < $1.start })

    guard let bSpan = bottomSpan, let tSpan = topSpan else {
        return (0.0, 1.0)
    }
    let rawBottom = bSpan.end
    let rawTop = tSpan.start
    guard rawTop - rawBottom >= 0.28 else {
        return (0.0, 1.0)
    }

    // 利用上下信箱边近似对称约束，防止暗夜画面单侧阴影把有效画面边界误推过深
    let clampedBottom = min(rawBottom, min(0.40, (1.0 - rawTop) + 0.08))
    let clampedTop = max(rawTop, max(0.55, (1.0 - rawBottom) - 0.18))
    guard clampedTop - clampedBottom >= 0.28 else {
        return (0.0, 1.0)
    }
    return (clampedBottom, clampedTop)
}

func runAnalysis(
    on cgImage: CGImage,
    imageSource: CGImageSource? = nil,
    compareWith: String? = nil,
    windowRefs: [(label: String, path: String)] = [],
    castRefs: [(name: String, path: String)] = [],
    mode: String = "auto",
    knownTitle: String = "",
    subtitleLang: String = "auto",
    isLocalPlayer: Bool = false,
    knownDurationSec: Double = 0.0,
    knownPaused: Bool = false
) -> (
    subtitles: [String],
    sceneTexts: [String],
    progress: String,
    titleHint: String,
    allTexts: [[String: Any]],
    visualDiff: Float?,
    isSceneChange: Bool,
    isPaused: Bool,
    faceSummary: String,
    onScreenCharacters: [String],
    minWindowDiff: Float?,
    matchedWindowLabel: String,
    contentMode: String,
    subtitleLang: String,
    bilingualDetected: Bool
) {
    var subtitles: [String] = []
    var sceneTexts: [String] = []
    var progress: String = ""
    var titleHint: String = ""
    var allTexts: [[String: Any]] = []
    var isPaused = knownPaused

    let textReq = VNRecognizeTextRequest()
    textReq.recognitionLevel = .accurate
    textReq.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US", "ko-KR", "ja-JP"]
    textReq.usesLanguageCorrection = true
    if #available(macOS 13.0, *) {
        textReq.automaticallyDetectsLanguage = true
    }

    let faceReq = VNDetectFaceRectanglesRequest()

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    try? handler.perform([textReq, faceReq])

    let pauseKeywords = sharedPauseKeywords
    let progressRegex = sharedProgressRegex

    func isPlausibleOcrTitle(_ text: String) -> Bool {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty || isSharedSubtitleNoise(t) {
            return false
        }
        let cleaned = t.trimmingCharacters(in: CharacterSet(charactersIn: "•·▪◆▶►▷<>[]【】()（）|\\/-_ "))
        if cleaned.count < 2 { return false }
        let range = NSRange(cleaned.startIndex..<cleaned.endIndex, in: cleaned)
        if sharedTitleNoiseRegex?.firstMatch(in: cleaned, range: range) != nil {
            return false
        }
        let hasCJK = cleaned.range(of: "[\\p{Han}\\p{Hangul}\\p{Hiragana}\\p{Katakana}]", options: .regularExpression) != nil
        if !hasCJK && cleaned.count < 4 { return false }
        return true
    }

    var titleCandidate: (text: String, x: CGFloat, y: CGFloat)? = nil

    let observations = textReq.results ?? []
    let imgWidthD = Double(cgImage.width)
    let imgHeightD = Double(cgImage.height)
    var parsedObs: [(text: String, conf: Float, x: CGFloat, y: CGFloat, w: CGFloat, h: CGFloat, midX: CGFloat, maxY: CGFloat, isWatermarkBrand: Bool, isProgressMatch: Bool, isTilted: Bool)] = []

    for obs in observations {
        guard let candidate = obs.topCandidates(1).first else { continue }
        let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { continue }

        if pauseKeywords.contains(where: { text.contains($0) }) {
            isPaused = true
        }

        let box = obs.boundingBox
        let x = box.origin.x
        let y = box.origin.y
        let w = box.size.width
        let h = box.size.height
        let midX = x + w / 2.0
        let maxY = y + h

        let isWatermarkBrand = ["独播", "全网独播", "首播", "芒果", "优酷", "爱奇艺", "iQIYI", "腾讯视频", "bilibili", "哔哩哔哩", "MGTV", "VIP", "资料来源于网络", "素材来源于网络", "来源于网络", "纯属虚构"].contains { text.localizedCaseInsensitiveContains($0) }
        let textRange = NSRange(text.startIndex..<text.endIndex, in: text)
        let progMatch = progressRegex?.firstMatch(in: text, range: textRange)
        let isProgressMatch = progMatch != nil

        if let m = progMatch, (y < 0.28 && x < 0.55) || (isLocalPlayer && (y < 0.30 || y > 0.68)) {
            let ns = text as NSString
            let cur = ns.substring(with: m.range(at: 1)).replacingOccurrences(of: "：", with: ":")
            let tot = ns.substring(with: m.range(at: 2)).replacingOccurrences(of: "：", with: ":")
            progress = "\(cur) / \(tot)"
        } else if y > 0.88 && x < 0.55 && !isWatermarkBrand && candidate.confidence >= 0.45 && isPlausibleOcrTitle(text) {
            if let cur = titleCandidate {
                if y > cur.y + 0.02 || (abs(y - cur.y) <= 0.02 && x < cur.x) {
                    titleCandidate = (text: text, x: x, y: y)
                }
            } else {
                titleCandidate = (text: text, x: x, y: y)
            }
        }

        parsedObs.append((
            text: text,
            conf: candidate.confidence,
            x: x,
            y: y,
            w: w,
            h: h,
            midX: midX,
            maxY: maxY,
            isWatermarkBrand: isWatermarkBrand,
            isProgressMatch: isProgressMatch,
            isTilted: isTiltedSubtitleObservation(obs, imageWidth: imgWidthD, imageHeight: imgHeightD)
        ))
    }

    if let bestTitle = titleCandidate {
        titleHint = bestTitle.text
    }

    // 本地播放器（如 IINA / QuickTime / mpv）进度条左右分离渲染时（左侧当前时间、右侧总时长或 -剩余时间），做配对拼接兜底
    var oscProgressIndices: Set<Int> = []
    var hasLocalOscBar = false
    let singleTimeRegex = try? NSRegularExpression(pattern: "^(-?)(\\d{1,2}[:：]\\d{2}(?:[:：]\\d{2})?)$")
    let embeddedOscTimeRegex = try? NSRegularExpression(pattern: "(?:^|\\s)(-?)(\\d{1,2}[:：;]\\d{2}(?:[:：;]\\d{2})?)(?:\\s|$|[—\\-|+])")

    func extractOscTime(_ raw: String, allowEmbedded: Bool = false) -> (sec: Int, isNeg: Bool)? {
        let re = allowEmbedded ? embeddedOscTimeRegex : singleTimeRegex
        let ns = raw as NSString
        guard let m = re?.firstMatch(in: raw, options: [], range: NSRange(location: 0, length: ns.length)) else {
            return nil
        }
        let sign = ns.substring(with: m.range(at: 1))
        let rawT = ns.substring(with: m.range(at: 2))
            .replacingOccurrences(of: "：", with: ":")
            .replacingOccurrences(of: ";", with: ":")
        guard let sec = parseClockTimestampToSeconds(rawT) else { return nil }
        return (sec, !sign.isEmpty)
    }

    if progress.isEmpty {
        var leftTimes: [(idx: Int, sec: Int, midY: CGFloat, standalone: Bool)] = []
        var rightTimes: [(idx: Int, sec: Int, isNeg: Bool, midY: CGFloat, standalone: Bool)] = []
        for (idx, item) in parsedObs.enumerated() where item.y < 0.28 && !item.isProgressMatch {
            let isStandalone = extractOscTime(item.text, allowEmbedded: false) != nil
            if let parsed = extractOscTime(item.text, allowEmbedded: isLocalPlayer) {
                let midY = item.y + item.h / 2.0
                if !parsed.isNeg && item.x < 0.48 {
                    leftTimes.append((idx: idx, sec: parsed.sec, midY: midY, standalone: isStandalone))
                } else if item.x > 0.52 {
                    rightTimes.append((idx: idx, sec: parsed.sec, isNeg: parsed.isNeg, midY: midY, standalone: isStandalone))
                }
            }
        }
        var bestPair: (lIdx: Int, rIdx: Int, curSec: Int, totSec: Int, yDiff: CGFloat)? = nil
        for lt in leftTimes {
            for rt in rightTimes {
                let yDiff = abs(lt.midY - rt.midY)
                guard yDiff <= 0.06 else { continue }
                let totSec = rt.isNeg ? (lt.sec + rt.sec) : rt.sec
                guard totSec > 0 && lt.sec <= totSec else { continue }
                if bestPair == nil || yDiff < bestPair!.yDiff {
                    bestPair = (lt.idx, rt.idx, lt.sec, totSec, yDiff)
                }
            }
        }
        if let pair = bestPair {
            progress = "\(formatSecondsToHMS(Double(pair.curSec))) / \(formatSecondsToHMS(Double(pair.totSec)))"
            oscProgressIndices.insert(pair.lIdx)
            oscProgressIndices.insert(pair.rIdx)
            hasLocalOscBar = true
        } else if isLocalPlayer && knownDurationSec > 0 {
            let durInt = Int(knownDurationSec.rounded())
            if let lt = leftTimes.first(where: { $0.standalone && $0.sec <= durInt }) {
                progress = "\(formatSecondsToHMS(Double(lt.sec))) / \(formatSecondsToHMS(knownDurationSec))"
                oscProgressIndices.insert(lt.idx)
                hasLocalOscBar = true
            } else if let rt = rightTimes.first(where: { $0.standalone && $0.isNeg && $0.sec <= durInt }) {
                let curSec = max(0, durInt - rt.sec)
                progress = "\(formatSecondsToHMS(Double(curSec))) / \(formatSecondsToHMS(knownDurationSec))"
                oscProgressIndices.insert(rt.idx)
                hasLocalOscBar = true
            }
        }
    }

    // 本地播放器：当整帧 OCR 未扫到悬浮控制条的灰底小字时间时，对底部控制条区做 2x 放大无纠错补扫
    if isLocalPlayer && progress.isEmpty && cgImage.width >= 320 {
        let imgW = Double(cgImage.width)
        let imgH = Double(cgImage.height)
        let cropX = 0.22
        let cropYBottom = 0.04
        let cropW = 0.56
        let cropH = 0.22
        let oscRect = CGRect(
            x: imgW * cropX,
            y: imgH * (1.0 - cropYBottom - cropH),
            width: imgW * cropW,
            height: imgH * cropH
        )
        if let bandImg = cgImage.cropping(to: oscRect),
           let boostedOsc = upscaleCGImage(bandImg, scale: 2) {
            let oscReq = VNRecognizeTextRequest()
            oscReq.recognitionLevel = .accurate
            oscReq.recognitionLanguages = ["en-US"]
            oscReq.usesLanguageCorrection = false
            try? VNImageRequestHandler(cgImage: boostedOsc, options: [:]).perform([oscReq])

            var leftTimes: [(sec: Int, midY: Double, standalone: Bool)] = []
            var rightTimes: [(sec: Int, secIsNeg: Bool, midY: Double, standalone: Bool)] = []
            for obs in (oscReq.results ?? []) {
                guard let cand = obs.topCandidates(1).first else { continue }
                let t = cand.string.trimmingCharacters(in: .whitespacesAndNewlines)
                let b = obs.boundingBox
                let fullX = cropX + Double(b.origin.x) * cropW
                let fullY = cropYBottom + Double(b.origin.y) * cropH
                let fullH = Double(b.size.height) * cropH
                let midY = fullY + fullH / 2.0

                let tr = NSRange(t.startIndex..<t.endIndex, in: t)
                if let m = progressRegex?.firstMatch(in: t, range: tr) {
                    let ns = t as NSString
                    let cur = ns.substring(with: m.range(at: 1)).replacingOccurrences(of: "：", with: ":")
                    let tot = ns.substring(with: m.range(at: 2)).replacingOccurrences(of: "：", with: ":")
                    if let curS = parseClockTimestampToSeconds(cur), let totS = parseClockTimestampToSeconds(tot), totS > 0 {
                        progress = "\(formatSecondsToHMS(Double(curS))) / \(formatSecondsToHMS(Double(totS)))"
                        hasLocalOscBar = true
                        break
                    }
                }
                let isStandalone = extractOscTime(t, allowEmbedded: false) != nil
                if let parsed = extractOscTime(t, allowEmbedded: true) {
                    if !parsed.isNeg && fullX < 0.48 {
                        leftTimes.append((sec: parsed.sec, midY: midY, standalone: isStandalone))
                    } else if fullX > 0.52 {
                        rightTimes.append((sec: parsed.sec, secIsNeg: parsed.isNeg, midY: midY, standalone: isStandalone))
                    }
                }
            }
            if progress.isEmpty {
                var bestPair: (curSec: Int, totSec: Int, yDiff: Double)? = nil
                for lt in leftTimes {
                    for rt in rightTimes {
                        let yDiff = abs(lt.midY - rt.midY)
                        guard yDiff <= 0.05 else { continue }
                        let totSec = rt.secIsNeg ? (lt.sec + rt.sec) : rt.sec
                        guard totSec > 0 && lt.sec <= totSec else { continue }
                        if bestPair == nil || yDiff < bestPair!.yDiff {
                            bestPair = (lt.sec, totSec, yDiff)
                        }
                    }
                }
                if let pair = bestPair {
                    progress = "\(formatSecondsToHMS(Double(pair.curSec))) / \(formatSecondsToHMS(Double(pair.totSec)))"
                    hasLocalOscBar = true
                } else if knownDurationSec > 0 {
                    let durInt = Int(knownDurationSec.rounded())
                    if let lt = leftTimes.first(where: { $0.standalone && $0.sec <= durInt }) {
                        progress = "\(formatSecondsToHMS(Double(lt.sec))) / \(formatSecondsToHMS(knownDurationSec))"
                        hasLocalOscBar = true
                    } else if let rt = rightTimes.first(where: { $0.standalone && $0.secIsNeg && $0.sec <= durInt }) {
                        let curSec = max(0, durInt - rt.sec)
                        progress = "\(formatSecondsToHMS(Double(curSec))) / \(formatSecondsToHMS(knownDurationSec))"
                        hasLocalOscBar = true
                    }
                }
            }
        }
    }

    if isLocalPlayer {
        for (idx, item) in parsedObs.enumerated() where item.y < 0.24 {
            if extractOscTime(item.text, allowEmbedded: false) != nil {
                oscProgressIndices.insert(idx)
                hasLocalOscBar = true
            }
        }
    }

    let effectiveMode = detectContentMode(title: knownTitle.isEmpty ? titleHint : knownTitle, explicitMode: mode)
    let activeVideoBounds = detectActiveVideoVerticalBounds(in: cgImage)
    let videoBottomY = CGFloat(activeVideoBounds.bottomY)
    let videoTopY = CGFloat(activeVideoBounds.topY)
    let videoH = max(CGFloat(0.28), videoTopY - videoBottomY)
    let videoBottomD = Double(videoBottomY)
    let videoHD = Double(videoH)
    let baseSubtitleMaxY: CGFloat = (effectiveMode == "variety") ? 0.21 : 0.28
    let subtitleMaxY: CGFloat = max(baseSubtitleMaxY, videoBottomY + baseSubtitleMaxY * videoH)
    let watermarkMinY: CGFloat = min(0.70, videoBottomY + 0.70 * videoH)
    let topCornerMinY: CGFloat = min(0.80, videoBottomY + 0.80 * videoH)
    let sceneTextMaxY: CGFloat = min(0.86, videoBottomY + 0.86 * videoH)

    typealias SubItem = (text: String, x: Double, y: Double, w: Double, h: Double, conf: Double)
    var subtitleItems: [SubItem] = []
    var sceneTextItems: [(text: String, x: Double, y: Double)] = []

    func isSubtitleNoise(_ text: String) -> Bool {
        return isSharedSubtitleNoise(text)
    }

    func isVarietyBannerOrnament(_ text: String) -> Bool {
        return isSharedVarietyBannerOrnament(text)
    }

    func sameSubtitleLine(_ a: SubItem, _ b: SubItem) -> Bool {
        let overlap = min(a.y + a.h, b.y + b.h) - max(a.y, b.y)
        let minH = max(0.001, min(a.h, b.h))
        if overlap >= 0.35 * minH {
            return true
        }
        let midA = a.y + a.h / 2.0
        let midB = b.y + b.h / 2.0
        return abs(midA - midB) <= min(0.035, max(a.h, b.h) * 0.65)
    }

    func isSpeakerZoneItem(_ item: SubItem) -> Bool {
        let speakerMaxY = max(0.19, videoBottomD + 0.19 * videoHD)
        return item.x >= 0.15 && item.x < 0.40 && item.w <= 0.20 && item.y <= speakerMaxY && item.h <= 0.14
    }

    func isPlausibleOscPillSubtitle(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return false }
        if trimmed.range(of: "^\\d+(?:\\.\\d+)?[xX]$", options: .regularExpression) != nil {
            return false
        }
        if ["II", "HD", "SD", "4K", "8K", "CC", "PIP", "OSC", "SUB", "MPV", "VOL", "AIR"].contains(trimmed.uppercased()) {
            return false
        }
        if containsHan(trimmed) {
            return true
        }
        let letterCount = trimmed.unicodeScalars.filter { CharacterSet.letters.contains($0) }.count
        return letterCount >= 2
    }

    let varietyBadgeMinY = videoBottomY + 0.025 * videoH
    let varietyBadgeMaxY = max(CGFloat(0.19), videoBottomY + 0.19 * videoH)
    let varietyBadgeTopY = max(CGFloat(0.27), videoBottomY + 0.27 * videoH)
    let varietyFlowerMaxY = max(CGFloat(0.24), videoBottomY + 0.24 * videoH)
    let varietyFlowerCapY = max(CGFloat(0.45), videoBottomY + 0.45 * videoH)

    var bottomProgressMaxY: CGFloat = 0.0
    for (obsIdx, item) in parsedObs.enumerated() {
        let isBottomProg = (item.isProgressMatch && item.y < 0.28 && item.x < 0.55) || (oscProgressIndices.contains(obsIdx) && item.y < 0.28)
        if isBottomProg {
            bottomProgressMaxY = max(bottomProgressMaxY, item.maxY)
        }
    }

    for (obsIdx, item) in parsedObs.enumerated() {
        let text = item.text
        let x = item.x
        let y = item.y
        let w = item.w
        let h = item.h
        let midX = item.midX
        let maxY = item.maxY
        var role = "other"

        // 综艺底部左侧说话人花字名牌（通常为大号斜体/手写体，高度可达 0.13，位于字幕条左侧 x∈[0.16,0.40]）
        let isSpeakerBadgeCandidate = (effectiveMode == "variety")
            && y >= varietyBadgeMinY && y <= varietyBadgeMaxY && maxY <= varietyBadgeTopY
            && x >= 0.16 && x <= 0.40 && w <= 0.20 && h <= 0.135
            && midX >= 0.20 && midX <= 0.46
        let isLeftCornerAd = (effectiveMode == "variety")
            ? (!isSpeakerBadgeCandidate && (midX < 0.25 || (x < 0.23 && w < 0.18)))
            : (midX < 0.18 || (x < 0.16 && w < 0.14))
        let isVarietyFlowerBox = (effectiveMode == "variety") && !isSpeakerBadgeCandidate && (maxY > varietyFlowerMaxY || h > 0.085)
        let isBottomBarControl = (bottomProgressMaxY > 0.0 && y < bottomProgressMaxY + 0.005 && h <= 0.05 && w <= 0.35)
            || (videoBottomY >= 0.06 && (y + h * 0.5) < videoBottomY && h <= 0.045 && w <= 0.18)
        let isOversizedPropBox = (effectiveMode != "variety") && (h > 0.135 || maxY > subtitleMaxY + 0.08)

        if (item.isProgressMatch && ((y < 0.28 && x < 0.55) || (isLocalPlayer && (y < 0.30 || y > 0.68)))) || oscProgressIndices.contains(obsIdx) {
            role = "progress"
        } else if isLocalPlayer && hasLocalOscBar && y >= 0.05 && y <= 0.25 && x >= 0.22 && x <= 0.78 && w <= 0.30 && !isPlausibleOscPillSubtitle(text) {
            role = "bottom_controls"
        } else if isBottomBarControl {
            role = "bottom_controls"
        } else if item.isWatermarkBrand && y > watermarkMinY {
            role = "watermark"
        } else if y > 0.88 && x < 0.55 && !item.isWatermarkBrand && item.conf >= 0.45 && isPlausibleOcrTitle(text) {
            role = "episode_title"
        } else if y > topCornerMinY && (x < 0.32 || x > 0.68 || item.isWatermarkBrand) {
            role = "watermark"
        } else if y <= subtitleMaxY && (x > 0.68 || midX > 0.72 || isLeftCornerAd) {
            role = "corner_ad"
        } else if (y >= 0.008 || maxY >= 0.045) && y <= subtitleMaxY && !isVarietyFlowerBox && !isOversizedPropBox && midX >= 0.20 && midX <= 0.88 && x < 0.68 {
            if effectiveMode != "variety" && item.isTilted {
                // 影视剧模式下倾斜/倒置文字多为画面内手机屏幕、书信或地面喷字，不混入台词
                role = "tilted_prop"
            } else if !isSubtitleNoise(text) && !(effectiveMode == "variety" && isVarietyBannerOrnament(text)) {
                subtitleItems.append((text: text, x: Double(x), y: Double(y), w: Double(w), h: Double(h), conf: Double(item.conf)))
                role = "subtitle"
            } else {
                role = "ui_noise"
            }
        } else if isVarietyFlowerBox && y <= varietyFlowerCapY && midX >= 0.08 && midX <= 0.88 {
            role = "variety_flower"
        } else if y < 0.015 {
            role = "bottom_controls"
        } else if effectiveMode != "variety" && y > subtitleMaxY && y <= sceneTextMaxY && midX >= 0.12 && midX <= 0.88 && !item.isWatermarkBrand && item.conf >= 0.60 && isPlausibleOcrTitle(text) {
            // 仅在影视剧/电影模式提取画面中部道具文字、书信特写、牌匾、地点/时间字卡
            sceneTextItems.append((text: text, x: Double(x), y: Double(y)))
            role = "scene_text"
        }

        allTexts.append([
            "text": text,
            "role": role,
            "x": round(x * 1000) / 1000,
            "y": round(y * 1000) / 1000,
            "w": round(w * 1000) / 1000,
            "h": round(h * 1000) / 1000,
            "confidence": round(Double(item.conf) * 1000) / 1000
        ])
    }

    // 综艺模式下若底层已有正常台词（相对画面底 <= 0.16），丢弃更高的漂浮花字/道具残字，但保留说话人名牌
    let varietyBaseLineY = max(0.16, videoBottomD + 0.16 * videoHD)
    let varietyKeepLineY = max(0.17, videoBottomD + 0.17 * videoHD)
    if effectiveMode == "variety" && subtitleItems.contains(where: { $0.y <= varietyBaseLineY && $0.h <= 0.08 }) {
        subtitleItems = subtitleItems.filter { $0.y <= varietyKeepLineY || isSpeakerZoneItem($0) }
    }

    // 影视剧模式下若字幕区同时出现 >=3 行垂直堆叠且整体置信度较低，多为道具纸张/片尾字幕表扫描而非正常对白
    if effectiveMode != "variety" && subtitleItems.count >= 3 {
        var distinctY: [Double] = []
        for si in subtitleItems.sorted(by: { $0.y < $1.y }) {
            if let lastY = distinctY.last, abs(si.y - lastY) <= 0.035 {
                continue
            }
            distinctY.append(si.y)
        }
        let avgConf = subtitleItems.reduce(0.0) { $0 + $1.conf } / Double(subtitleItems.count)
        if distinctY.count >= 3 && avgConf <= 0.42 {
            subtitleItems.removeAll()
        }
    }

    // 局部放大与白字低饱和掩码辅助函数：用于剥离花哨背景（如条纹衣服、立牌）提升综艺台词与说话人花字识别率
    func makeWhiteSubtitleMask(_ crop: CGImage, minChannel: Int = 180, maxSpread: Int = 42) -> CGImage? {
        let cw = crop.width
        let ch = crop.height
        guard cw > 0, ch > 0,
              let srgb = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(
                  data: nil,
                  width: cw,
                  height: ch,
                  bitsPerComponent: 8,
                  bytesPerRow: cw * 4,
                  space: srgb,
                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
              ) else {
            return nil
        }
        ctx.draw(crop, in: CGRect(x: 0, y: 0, width: cw, height: ch))
        guard let raw = ctx.data else { return nil }
        let ptr = raw.bindMemory(to: UInt8.self, capacity: cw * ch * 4)
        var gray = [UInt8](repeating: 255, count: cw * ch)
        for i in 0..<(cw * ch) {
            let off = i * 4
            let r = Int(ptr[off])
            let g = Int(ptr[off + 1])
            let b = Int(ptr[off + 2])
            let minC = min(r, min(g, b))
            let maxC = max(r, max(g, b))
            let lum = (r + g + b) / 3
            if minC > minChannel && (maxC - minC) < maxSpread {
                gray[i] = UInt8(max(0, 255 - (lum - minChannel) * 3))
            }
        }
        let gcs = CGColorSpaceCreateDeviceGray()
        guard let prov = CGDataProvider(data: Data(gray) as CFData) else { return nil }
        return CGImage(
            width: cw,
            height: ch,
            bitsPerComponent: 8,
            bitsPerPixel: 8,
            bytesPerRow: cw,
            space: gcs,
            bitmapInfo: CGBitmapInfo(rawValue: 0),
            provider: prov,
            decode: nil,
            shouldInterpolate: false,
            intent: .defaultIntent
        )
    }

    func ocrSubtitleBand(_ img: CGImage, cropX: Double, cropYBottom: Double, cropW: Double, cropH: Double, allowTallSpeaker: Bool = false) -> [SubItem] {
        let req = VNRecognizeTextRequest()
        req.recognitionLevel = .accurate
        req.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US", "ko-KR", "ja-JP"]
        req.usesLanguageCorrection = true
        if #available(macOS 13.0, *) {
            req.automaticallyDetectsLanguage = true
        }
        try? VNImageRequestHandler(cgImage: img, options: [:]).perform([req])
        var items: [SubItem] = []
        for obs in (req.results ?? []) {
            guard let cand = obs.topCandidates(1).first else { continue }
            let t = cand.string.trimmingCharacters(in: .whitespacesAndNewlines)
            if t.isEmpty || isSubtitleNoise(t) || isVarietyBannerOrnament(t) { continue }
            if t.range(of: "^[•·▪◆▶►▷,，.。;；:：!！?？\\-_=+|~\\s]+", options: .regularExpression) != nil && t.range(of: "\\p{Han}", options: .regularExpression) == nil {
                continue
            }
            if t.hasPrefix("•") || t.hasPrefix("，") || t.hasPrefix(",") { continue }
            let tRange = NSRange(t.startIndex..<t.endIndex, in: t)
            if progressRegex?.firstMatch(in: t, range: tRange) != nil { continue }
            let b = obs.boundingBox
            let fullX = cropX + Double(b.origin.x) * cropW
            let fullY = cropYBottom + Double(b.origin.y) * cropH
            let fullW = Double(b.size.width) * cropW
            let fullH = Double(b.size.height) * cropH
            let maxAllowedH = allowTallSpeaker ? 0.145 : 0.095
            let minMidX = allowTallSpeaker ? 0.19 : 0.25
            if fullH > maxAllowedH || fullX >= 0.68 || fullX + fullW / 2.0 < minMidX { continue }
            if t.range(of: "\\p{Han}", options: .regularExpression) == nil && cand.confidence < 0.50 { continue }
            items.append((text: t, x: fullX, y: fullY, w: fullW, h: fullH, conf: Double(cand.confidence)))
        }
        return items
    }

    if !isPaused && effectiveMode == "variety" && cgImage.width >= 1000 {
        let hasBareSpeakerOnly = (subtitleItems.count == 1 && isSpeakerZoneItem(subtitleItems[0]))
        let hasSuspiciousLowConfBox = subtitleItems.contains {
            $0.x >= 0.35 && $0.y <= varietyBaseLineY && $0.conf <= 0.35 && ($0.h >= 0.068 || $0.text.count >= 6)
        }
        if hasBareSpeakerOnly || hasSuspiciousLowConfBox {
            let imgW = Double(cgImage.width)
            let imgH = Double(cgImage.height)
            let cropX = 0.22
            let cropYBottom = videoBottomD + 0.04 * videoHD
            let cropW = 0.54
            let cropH = min(0.85 - cropYBottom, max(0.08, 0.13 * videoHD))
            let cgCropRect = CGRect(
                x: imgW * cropX,
                y: imgH * (1.0 - cropYBottom - cropH),
                width: imgW * cropW,
                height: imgH * cropH
            )
            if let bandImg = cgImage.cropping(to: cgCropRect) {
                var rescued: [SubItem] = []
                if let maskImg = makeWhiteSubtitleMask(bandImg) {
                    let maskItems = ocrSubtitleBand(maskImg, cropX: cropX, cropYBottom: cropYBottom, cropW: cropW, cropH: cropH, allowTallSpeaker: true)
                    let goodMaskDlg = maskItems.contains {
                        $0.x >= 0.35 && $0.conf >= 0.50 && $0.text.range(of: "\\p{Han}{2,}", options: .regularExpression) != nil
                    }
                    if goodMaskDlg {
                        rescued = maskItems
                    }
                }
                if rescued.isEmpty && hasBareSpeakerOnly {
                    let plainItems = ocrSubtitleBand(bandImg, cropX: cropX, cropYBottom: cropYBottom, cropW: cropW, cropH: cropH, allowTallSpeaker: true)
                    let goodPlainDlg = plainItems.contains {
                        $0.x >= 0.35 && $0.conf >= 0.45 && $0.text.range(of: "\\p{Han}{2,}", options: .regularExpression) != nil
                    }
                    if goodPlainDlg {
                        rescued = plainItems
                    }
                }
                if !rescued.isEmpty {
                    let hasRescuedSpeaker = rescued.contains { isSpeakerZoneItem($0) }
                    if !hasRescuedSpeaker, let origSpeaker = subtitleItems.first(where: { isSpeakerZoneItem($0) }) {
                        rescued.insert(origSpeaker, at: 0)
                    } else if let rIdx = rescued.firstIndex(where: { isSpeakerZoneItem($0) }),
                              let origSpeaker = subtitleItems.first(where: { isSpeakerZoneItem($0) }),
                              origSpeaker.conf > rescued[rIdx].conf {
                        rescued[rIdx] = origSpeaker
                    }
                    subtitleItems = rescued
                }
            }
        }
    }

    // 综艺模式下：当已识别到台词但左侧说话人花字缺失、残缺（仅1字）或置信度偏低时，对说话人名牌区做精裁放大+白字掩码补扫
    if !isPaused && effectiveMode == "variety" && cgImage.width >= 480 {
        let mainDlgOpt = subtitleItems
            .filter { $0.x >= 0.34 && $0.y <= varietyKeepLineY && $0.text.range(of: "\\p{Han}{2,}", options: .regularExpression) != nil }
            .max { a, b in a.text.count < b.text.count }
        if let mainDlg = mainDlgOpt {
            let existingSpeakerIdx = subtitleItems.firstIndex { si in
                si.x < mainDlg.x - 0.01 && isSpeakerZoneItem(si) && sameSubtitleLine(si, mainDlg)
            }
            let existingSpeaker = existingSpeakerIdx.map { subtitleItems[$0] }
            func speakerQualityScore(_ item: SubItem) -> Double {
                let clean = item.text
                    .trimmingCharacters(in: CharacterSet(charactersIn: "[]【】（）［］「」()•·* "))
                    .replacingOccurrences(of: " ", with: "")
                if clean.range(of: "^\\p{Han}{2,3}$", options: .regularExpression) != nil {
                    return 2.0 + item.conf
                }
                if clean.range(of: "^[A-Z][a-zA-Z'\\-]{2,14}$", options: .regularExpression) != nil {
                    return 1.8 + item.conf
                }
                if clean.range(of: "^\\p{Han}{4}$", options: .regularExpression) != nil {
                    return 1.4 + item.conf
                }
                if clean.range(of: "^\\p{Han}$", options: .regularExpression) != nil {
                    return 0.6 + item.conf * 0.5
                }
                return 0.2 + item.conf * 0.3
            }
            let needSpeakerRescue: Bool
            if let sp = existingSpeaker {
                needSpeakerRescue = speakerQualityScore(sp) < 2.70
            } else {
                needSpeakerRescue = true
            }
            if needSpeakerRescue {
                let imgW = Double(cgImage.width)
                let imgH = Double(cgImage.height)
                let cropX = max(0.16, min(0.24, mainDlg.x - 0.22))
                let cropRight = min(0.44, max(mainDlg.x + 0.01, 0.38))
                let cropW = max(0.14, cropRight - cropX)
                let cropYBottom = max(0.02, mainDlg.y - 0.035)
                let cropH = min(0.19, max(0.14, mainDlg.h * 3.4))
                let cgCropRect = CGRect(
                    x: imgW * cropX,
                    y: imgH * (1.0 - cropYBottom - cropH),
                    width: imgW * cropW,
                    height: imgH * cropH
                )
                if let badgeImg = cgImage.cropping(to: cgCropRect) {
                    let boostedImg = (badgeImg.width < 520 ? upscaleCGImage(badgeImg, scale: 2) : nil) ?? badgeImg
                    var candidates: [SubItem] = ocrSubtitleBand(boostedImg, cropX: cropX, cropYBottom: cropYBottom, cropW: cropW, cropH: cropH, allowTallSpeaker: true)
                    if let maskImg = makeWhiteSubtitleMask(boostedImg, minChannel: 165, maxSpread: 55) {
                        candidates.append(contentsOf: ocrSubtitleBand(maskImg, cropX: cropX, cropYBottom: cropYBottom, cropW: cropW, cropH: cropH, allowTallSpeaker: true))
                    }
                    let validCands = candidates.filter { cand in
                        cand.x < mainDlg.x - 0.005 && cand.w <= 0.20 && sameSubtitleLine(cand, mainDlg)
                            && !mainDlg.text.contains(cand.text)
                            && cand.conf >= 0.35
                    }
                    if let bestCand = validCands.max(by: { speakerQualityScore($0) < speakerQualityScore($1) }) {
                        let bestScore = speakerQualityScore(bestCand)
                        let origScore = existingSpeaker.map { speakerQualityScore($0) } ?? 0.0
                        if bestScore > origScore + 0.15 && bestScore >= 1.5 {
                            if let idx = existingSpeakerIdx {
                                subtitleItems[idx] = bestCand
                            } else {
                                subtitleItems.insert(bestCand, at: 0)
                            }
                        }
                    }
                }
            }
        }
    }

    // 按阅读顺序排序：同一行（纵向重叠或中心接近）左侧在前（X 较小），不同行则上行在前（Y 较大）
    subtitleItems.sort { a, b in
        if sameSubtitleLine(a, b) {
            return a.x < b.x
        }
        return (a.y + a.h / 2.0) > (b.y + b.h / 2.0)
    }
    sceneTextItems.sort { a, b in
        if abs(a.y - b.y) > 0.04 {
            return a.y > b.y
        }
        return a.x < b.x
    }

    // 同一行水平高度重叠超过 45% 的重复识别框去重（保留置信度更高、文本更完整者）
    if subtitleItems.count >= 2 {
        var deduped: [SubItem] = []
        for item in subtitleItems {
            if let idx = deduped.firstIndex(where: { prev in
                guard sameSubtitleLine(prev, item) else { return false }
                let overlap = min(prev.x + prev.w, item.x + item.w) - max(prev.x, item.x)
                let minW = min(prev.w, item.w)
                return minW > 0 && overlap > 0.45 * minW
            }) {
                let prev = deduped[idx]
                if item.conf > prev.conf + 0.05 || (abs(item.conf - prev.conf) <= 0.05 && item.text.count > prev.text.count) {
                    deduped[idx] = item
                }
            } else {
                deduped.append(item)
            }
        }
        subtitleItems = deduped
    }

    if effectiveMode != "variety" && !subtitleItems.isEmpty {
        let beforeCount = subtitleItems.count
        subtitleItems = filterDramaSubtitleItems(
            subtitleItems,
            videoBottomY: videoBottomD,
            videoH: videoHD,
            extract: { (text: $0.text, x: $0.x, y: $0.y, w: $0.w, h: $0.h, conf: $0.conf) },
            sameLine: sameSubtitleLine
        )
        if subtitleItems.count < beforeCount {
            // 同步将剔除框在 allTexts 中的 role 降级为 filtered_noise，防止低置信度杂物拉低整句 ocr_conf 统计
            let keptKeys = Set(subtitleItems.map { "\(round($0.x * 1000) / 1000)|\(round($0.y * 1000) / 1000)|\($0.text)" })
            for i in allTexts.indices {
                if (allTexts[i]["role"] as? String) == "subtitle" {
                    let key = "\(allTexts[i]["x"] ?? 0)|\(allTexts[i]["y"] ?? 0)|\(allTexts[i]["text"] ?? "")"
                    if !keptKeys.contains(key) {
                        allTexts[i]["role"] = "filtered_noise"
                    }
                }
            }
        }
    }

    if effectiveMode == "variety" && !subtitleItems.isEmpty {
        // 综艺模式下，按纵向重叠/中心对齐聚合同行，将左侧说话人花字名牌与右侧台词合成为 "说话人：台词"，并过滤孤立残缺名牌
        var lines: [[SubItem]] = []
        for si in subtitleItems {
            if let lastLine = lines.last, lastLine.contains(where: { sameSubtitleLine($0, si) }) {
                lines[lines.count - 1].append(si)
            } else {
                lines.append([si])
            }
        }
        var formattedSubs: [String] = []
        for rawLine in lines {
            let line = rawLine.sorted { $0.x < $1.x }.filter { !isVarietyBannerOrnament($0.text) }
            if line.isEmpty { continue }
            if line.count >= 2 {
                let left = line[0]
                let rawTrimmed = left.text
                    .trimmingCharacters(in: CharacterSet(charactersIn: "[]【】（）［］「」()•·* "))
                    .replacingOccurrences(of: " ", with: "")
                let nextText = line[1].text.trimmingCharacters(in: .whitespacesAndNewlines)
                let gap = line[1].x - (left.x + left.w)
                var speakerName: String? = nil
                if rawTrimmed.range(of: "^\\p{Han}{2,4}$", options: .regularExpression) != nil {
                    speakerName = rawTrimmed
                } else if left.x >= 0.16 && left.x < 0.39 && left.w < 0.20,
                          let m = rawTrimmed.range(of: "^[0-9A-Za-z*•·▪◆▶►▷∞\"'“‘]+(\\p{Han}{2,4})$", options: .regularExpression) {
                    let candName = String(rawTrimmed[m]).replacingOccurrences(
                        of: "^[0-9A-Za-z*•·▪◆▶►▷∞\"'“‘]+",
                        with: "",
                        options: .regularExpression
                    )
                    if nextText.hasPrefix(candName) || gap >= 0.02 {
                        speakerName = candName
                    }
                } else if left.x >= 0.16 && left.x < 0.39 && left.w < 0.20,
                          let m = rawTrimmed.range(of: "^[\\p{Han}0-9*•·▪◆▶►▷∞]?([A-Z][a-zA-Z0-9'\\-]{2,14})$", options: .regularExpression) {
                    let candName = String(rawTrimmed[m]).replacingOccurrences(
                        of: "^[\\p{Han}0-9*•·▪◆▶►▷∞]+",
                        with: "",
                        options: .regularExpression
                    )
                    if gap >= 0.015 || nextText.range(of: "\\p{Han}", options: .regularExpression) != nil {
                        speakerName = candName
                    }
                } else if left.x >= 0.16 && left.x < 0.37 && left.w < 0.12 && gap >= 0.02,
                          rawTrimmed.range(of: "^\\p{Han}$", options: .regularExpression) != nil {
                    speakerName = rawTrimmed
                }
                if let name = speakerName, left.x < 0.40 && left.w < 0.20 {
                    var rest = line.dropFirst().map { $0.text }.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
                    if rest.hasPrefix(name) && rest.count > name.count {
                        let after = String(rest.dropFirst(name.count))
                        let trimmedAfter = after.trimmingCharacters(in: CharacterSet(charactersIn: " :：、，,"))
                        if !trimmedAfter.isEmpty && (after.first.map { " :：、，,".contains($0) } == true || trimmedAfter.range(of: "^[你我他她它这那要看别真没嗯哦啊]", options: .regularExpression) != nil) {
                            rest = trimmedAfter
                        }
                    }
                    if !rest.isEmpty {
                        formattedSubs.append("\(name)：\(rest)")
                    }
                    continue
                }
            } else if let only = line.first {
                // 跳过左栏孤立的说话人名牌（台词漏识时仅剩 "青椎" / "马天宇" 等）
                let trimmedOnly = only.text
                    .trimmingCharacters(in: CharacterSet(charactersIn: "[]【】（）［］「」()•·* "))
                    .replacingOccurrences(of: " ", with: "")
                if isSpeakerZoneItem(only) && trimmedOnly.count <= 5 {
                    continue
                }
            }
            formattedSubs.append(line.map { $0.text }.joined(separator: " "))
        }
        subtitles = formattedSubs
    } else {
        subtitles = subtitleItems.map { $0.text }
    }

    let normalizedSubLang = normalizeSubtitleLang(subtitleLang)
    let langFilterRes = filterSubtitlesByLang(subtitles, subtitleLang: normalizedSubLang)
    subtitles = langFilterRes.filtered
    let bilingualDetected = langFilterRes.bilingualDetected

    sceneTexts = (effectiveMode == "variety") ? [] : sceneTextItems.map { $0.text }

    if isPaused {
        subtitles.removeAll()
        sceneTexts.removeAll()
    }

    // 人脸构图检测与已登记角色定妆照同屏比对
    let validFaces = (faceReq.results ?? [])
        .filter { face in
            let box = face.boundingBox
            guard box.height >= 0.045 && (box.width * box.height) >= 0.0018 else { return false }
            // 综艺模式下过滤右下角圆圈反应小头像贴片
            if effectiveMode == "variety" && box.minX > 0.58 && box.minY < 0.42 && box.height < 0.22 {
                return false
            }
            return true
        }
        .sorted { ($0.boundingBox.width * $0.boundingBox.height) > ($1.boundingBox.width * $1.boundingBox.height) }

    var faceSummary = ""
    var onScreenCharacters: [String] = []
    if globalFpCache.count > 120 {
        globalFpCache.removeAll(keepingCapacity: true)
    }

    if effectiveMode != "variety" && !isPaused && !validFaces.isEmpty {
        if validFaces.count == 1 {
            let box = validFaces[0].boundingBox
            let shot = box.height >= 0.20 ? "单人特写" : "单人画面"
            faceSummary = "\(shot)(\(facePositionTag(box)))"
        } else if validFaces.count == 2 {
            faceSummary = "双人同框"
        } else {
            faceSummary = "多人同框(\(validFaces.count)人)"
        }

        if effectiveMode != "variety" && !castRefs.isEmpty {
            var castFpList: [(name: String, fp: VNFeaturePrintObservation)] = []
            for item in castRefs {
                if let fp = computeFeaturePrint(atPath: item.path, cache: &globalFpCache) {
                    castFpList.append((name: item.name, fp: fp))
                }
            }
            if !castFpList.isEmpty {
                let topFaces = Array(validFaces.prefix(2))
                var candidatePairs: [(faceIdx: Int, name: String, dist: Float, pos: String)] = []
                for (fIdx, faceObs) in topFaces.enumerated() {
                    guard let croppedFace = cropFaceCGImage(from: cgImage, box: faceObs.boundingBox),
                          let faceFp = computeFeaturePrint(for: croppedFace) else {
                        continue
                    }
                    var rowDists: [(name: String, dist: Float)] = []
                    for castItem in castFpList {
                        var dist: Float = 999.0
                        if (try? faceFp.computeDistance(&dist, to: castItem.fp)) != nil {
                            rowDists.append((name: castItem.name, dist: dist))
                        }
                    }
                    rowDists.sort { $0.dist < $1.dist }
                    guard let best = rowDists.first else { continue }
                    let secondDist = rowDists.count > 1 ? rowDists[1].dist : 999.0
                    let marginOk: Bool
                    let maxAllowed: Float
                    if castFpList.count == 1 {
                        // 单角色档案库无第二候选人做间隔对比，收紧阈值防止误把路人认成主角
                        marginOk = true
                        maxAllowed = 0.36
                    } else {
                        marginOk = (secondDist - best.dist) >= 0.015 || best.dist <= 0.35
                        maxAllowed = 0.44
                    }
                    guard marginOk && best.dist <= maxAllowed else { continue }
                    let pos = facePositionTag(faceObs.boundingBox)
                    for cand in rowDists where cand.dist <= maxAllowed {
                        candidatePairs.append((faceIdx: fIdx, name: cand.name, dist: cand.dist, pos: pos))
                    }
                }

                // 全局按最小距离优先分配，避免前序大框低分脸抢走后序近距离正脸的角色身份
                candidatePairs.sort { $0.dist < $1.dist }
                var usedFaces: Set<Int> = []
                var usedNames: Set<String> = []
                var assigned: [(faceIdx: Int, label: String)] = []
                for pair in candidatePairs {
                    if usedFaces.contains(pair.faceIdx) || usedNames.contains(pair.name) {
                        continue
                    }
                    usedFaces.insert(pair.faceIdx)
                    usedNames.insert(pair.name)
                    assigned.append((faceIdx: pair.faceIdx, label: "\(pair.name)(\(pair.pos))"))
                }
                assigned.sort { $0.faceIdx < $1.faceIdx }
                onScreenCharacters = assigned.map { $0.label }
            }
        }
    }

    // 计算与上一参考帧及滑窗内其他关键帧的视觉差分距离 (统一缩放到 480px 计算，消除原图与缓存图分辨率差异导致的虚高)
    var visualDiff: Float? = nil
    var isSceneChange = false
    var minWindowDiff: Float? = nil
    var matchedWindowLabel: String = ""

    if !isPaused,
       let normImg = (imageSource != nil ? downscaleImageSource(imageSource!, maxSide: 480) : nil) ?? downscaleCGImage(cgImage, maxSide: 480),
       let curFp = computeFeaturePrint(for: cropSceneContentForFeaturePrint(normImg)) {
        if let refPath = compareWith, !refPath.isEmpty,
           let refFp = computeFeaturePrint(atPath: refPath, cache: &globalFpCache, maxSide: 480, cropSceneContent: true) {
            var distance: Float = 0
            if (try? curFp.computeDistance(&distance, to: refFp)) != nil {
                visualDiff = round(distance * 1000) / 1000
                // Vision FeaturePrint Rev2（480px 裁去 UI 控制栏）双片实测标定：
                // 同机位对话/车内微动 0.30~0.49，正反打切回 < 0.62，真实切镜/构图突变 >= 0.76；
                // macOS 13 回落 Rev1 时沿用 0.48
                if #available(macOS 14.0, *) {
                    isSceneChange = distance >= 0.76
                } else {
                    isSceneChange = distance >= 0.48
                }
            }
        }

        for item in windowRefs {
            guard let winFp = computeFeaturePrint(atPath: item.path, cache: &globalFpCache, maxSide: 480, cropSceneContent: true) else { continue }
            var dist: Float = 0
            if (try? curFp.computeDistance(&dist, to: winFp)) != nil {
                let rounded = round(dist * 1000) / 1000
                if minWindowDiff == nil || rounded < minWindowDiff! {
                    minWindowDiff = rounded
                    matchedWindowLabel = item.label
                }
            }
        }
    }

    return (
        subtitles,
        sceneTexts,
        progress,
        titleHint,
        allTexts,
        visualDiff,
        isSceneChange,
        isPaused,
        faceSummary,
        onScreenCharacters,
        minWindowDiff,
        matchedWindowLabel,
        effectiveMode,
        normalizedSubLang,
        bilingualDetected
    )
}

struct ParsedCliArgs {
    var targetWid: Int? = nil
    var targetQuery: String? = nil
    var compareWith: String? = nil
    var contentMode: String = "auto"
    var subtitleLang: String = "auto"
    var windowRefs: [(label: String, path: String)] = []
    var castRefs: [(name: String, path: String)] = []
    var positionals: [String] = []
}

func parseCliArgs(_ args: [String], startIndex: Int) -> ParsedCliArgs {
    var parsed = ParsedCliArgs()
    var idx = startIndex
    while idx < args.count {
        let arg = args[idx]
        if arg == "--window-id" && idx + 1 < args.count {
            guard let wid = Int(args[idx + 1]) else {
                jsonExit(["error": "无效的 --window-id 参数: \(args[idx + 1])"])
            }
            parsed.targetWid = wid
            idx += 2
        } else if (arg == "--window-query" || arg == "--app") && idx + 1 < args.count {
            parsed.targetQuery = args[idx + 1]
            idx += 2
        } else if arg == "--compare-with" && idx + 1 < args.count {
            parsed.compareWith = args[idx + 1]
            idx += 2
        } else if arg == "--mode" && idx + 1 < args.count {
            parsed.contentMode = args[idx + 1].lowercased()
            idx += 2
        } else if arg == "--subtitle-lang" && idx + 1 < args.count {
            parsed.subtitleLang = normalizeSubtitleLang(args[idx + 1])
            idx += 2
        } else if arg == "--window-ref" && idx + 2 < args.count {
            parsed.windowRefs.append((label: args[idx + 1], path: args[idx + 2]))
            idx += 3
        } else if arg == "--cast-ref" && idx + 2 < args.count {
            parsed.castRefs.append((name: args[idx + 1], path: args[idx + 2]))
            idx += 3
        } else if !arg.hasPrefix("-") {
            parsed.positionals.append(arg)
            idx += 1
        } else {
            idx += 1
        }
    }
    return parsed
}

let args = CommandLine.arguments

// 模式 A00: 统一 480px 缩略图生成 (--thumb <in.jpg> <out.jpg>)
if args.count >= 4 && args[1] == "--thumb" {
    let ok = saveDownscaledJPEG(from: args[2], to: args[3], maxSide: 480)
    jsonExit(["mode": "thumb", "success": ok, "path": args[3]])
}

// 模式 A0: 智能人脸抠图 (--crop-face <in.jpg> <out_avatar.jpg> [largest|left|right|center])
if args.count >= 4 && args[1] == "--crop-face" {
    let inPath = args[2]
    let outPath = args[3]
    let strategy = args.count >= 5 ? args[4] : "largest"
    let result = cropCharacterAvatar(inPath: inPath, outPath: outPath, strategy: strategy)
    jsonExit(result)
}

// 模式 A: 生成动态多格分镜拼图（单张最多 9 格，1×1 / 2×1 / 2×2 / 3×2 / 3×3） (--make-grid <out.jpg> <img1> <label1> ... [--cast <avatar1> <name1> ...])
if args.count >= 5 && args[1] == "--make-grid" {
    let outPath = args[2]
    var pairs: [(String, String)] = []
    var castList: [(String, String)] = []
    var i = 3
    var inCastMode = false
    while i < args.count {
        if args[i] == "--cast" {
            inCastMode = true
            i += 1
            continue
        }
        if i + 1 < args.count {
            if inCastMode {
                castList.append((args[i], args[i + 1]))
            } else {
                pairs.append((args[i], args[i + 1]))
            }
            i += 2
        } else {
            break
        }
    }
    let ok = makeGridImage(outPath: outPath, pairs: pairs, castList: castList)
    jsonExit([
        "mode": "make_grid",
        "success": ok,
        "grid_path": outPath,
        "count": pairs.count,
        "cast_count": castList.count
    ])
}

// 模式 B: 仅对已有图片文件做 OCR 与视觉分析 (--ocr-only <image_path> [--mode auto|drama|variety] [--compare-with <ref>] [--window-ref <label> <path> ...] [--cast-ref <name> <path> ...])
if args.count >= 3 && args[1] == "--ocr-only" {
    let imgPath = args[2]
    let parsed = parseCliArgs(args, startIndex: 3)
    let url = URL(fileURLWithPath: imgPath)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let cgImg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        jsonExit(["error": "无法读取图片文件: \(imgPath)"])
    }
    let isLocal = parsed.targetQuery.map { isLocalVideoPlayerApp($0) } ?? false
    let analysis = runAnalysis(
        on: cgImg,
        imageSource: src,
        compareWith: parsed.compareWith,
        windowRefs: parsed.windowRefs,
        castRefs: parsed.castRefs,
        mode: parsed.contentMode,
        subtitleLang: parsed.subtitleLang,
        isLocalPlayer: isLocal
    )
    var outDict: [String: Any] = [
        "mode": "ocr_only",
        "content_mode": analysis.contentMode,
        "subtitle_lang": analysis.subtitleLang,
        "bilingual_detected": analysis.bilingualDetected,
        "image_path": imgPath,
        "episode_title": analysis.titleHint,
        "playback_progress": analysis.progress,
        "subtitles": analysis.subtitles,
        "scene_texts": analysis.sceneTexts,
        "is_scene_change": analysis.isSceneChange,
        "fp_revision": activeFeaturePrintRevision,
        "is_paused": analysis.isPaused,
        "face_summary": analysis.faceSummary,
        "on_screen_characters": analysis.onScreenCharacters,
        "all_ocr": analysis.allTexts
    ]
    if let diff = analysis.visualDiff {
        outDict["visual_diff"] = diff
    }
    if let minW = analysis.minWindowDiff {
        outDict["min_window_diff"] = minW
        outDict["matched_window_label"] = analysis.matchedWindowLabel
    }
    jsonExit(outDict)
}

@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ element: AXUIElement, _ wid: UnsafeMutablePointer<CGWindowID>) -> AXError

struct AXWindowMeta {
    let title: String
    let minimized: Bool
}

let supportedVideoApps: [String] = [
    "优酷", "youku",
    "哔哩哔哩", "bilibili", "bilibilipc",
    "爱奇艺", "iqiyi", "qiyimac",
    "芒果", "mgtv", "mango", "hunantv",
    "腾讯视频", "tencentvideo",
    "飞牛播放器",
    "iina", "vlc", "quicktime", "infuse", "mpv"
]

let excludedNonVideoApps: Set<String> = [
    "Code", "Visual Studio Code", "Terminal", "终端", "iTerm2", "Xcode", "Ghostty",
    "Alacritty", "Finder", "访达", "Warp", "Roxy", "Gemini", "Cursor",
    "Claude", "ChatGPT", "OpenCode", "WorkBuddy", "CodeBuddy CN", "Antigravity",
    "Muse", "Muse Desktop", "WeChat", "微信", "ToDesk", "LibreOffice",
    "Psyber", "psyber_app"
]

let localPlayerUtilityTitles: Set<String> = [
    "更新亮点", "release notes", "welcome to iina", "欢迎使用 iina",
    "preferences", "settings", "偏好设置", "设置", "inspector", "检查器",
    "about iina", "关于 iina", "open url", "打开 url", "log viewer", "日志查看器",
    "playlist", "播放列表", "history", "播放历史", "user scripts — user scripts",
    "window — opensubtitles", "opensubtitles", "user scripts"
]

let genericWinTitles: Set<String> = Set([
    "", "window", "无标题", "播放器", "小窗", "优酷", "youku", "bilibili", "哔哩哔哩", "b站",
    "iina", "vlc", "quicktime player", "infuse", "mpv",
    "爱奇艺", "iqiyi", "腾讯视频", "tencentvideo", "芒果tv", "芒果", "mgtv", "热门独播",
    "飞牛播放器"
]).union(localPlayerUtilityTitles)

func isIINAUtilityWindowTitle(_ title: String) -> Bool {
    let low = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if localPlayerUtilityTitles.contains(low) { return true }
    if low.hasPrefix("window — ") || low.hasPrefix("window - ") { return true }
    return false
}

func isGenericOrUtilityWindowTitle(_ title: String) -> Bool {
    let low = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return genericWinTitles.contains(low) || isIINAUtilityWindowTitle(low)
}

func isIINAApp(_ owner: String) -> Bool {
    return owner.lowercased().contains("iina")
}

func isLocalVideoPlayerApp(_ owner: String) -> Bool {
    let low = owner.lowercased()
    return ["iina", "vlc", "quicktime", "infuse", "mpv"].contains { low.contains($0) }
}

func formatSecondsToHMS(_ sec: Double) -> String {
    let secI = max(0, Int(sec.rounded()))
    let h = secI / 3600
    let m = (secI % 3600) / 60
    let s = secI % 60
    return String(format: "%02d:%02d:%02d", h, m, s)
}

func parseClockTimestampToSeconds(_ raw: String) -> Int? {
    let cleaned = raw.replacingOccurrences(of: "：", with: ":").trimmingCharacters(in: .whitespacesAndNewlines)
    let rawParts = cleaned.split(separator: ":", omittingEmptySubsequences: false)
    guard rawParts.count == 2 || rawParts.count == 3 else { return nil }
    let parts = rawParts.compactMap { Int($0) }
    guard parts.count == rawParts.count else { return nil }
    if parts.count == 3 {
        let (h, m, s) = (parts[0], parts[1], parts[2])
        guard h >= 0 && h <= 99 && m >= 0 && m < 60 && s >= 0 && s < 60 else { return nil }
        return h * 3600 + m * 60 + s
    }
    let (m, s) = (parts[0], parts[1])
    guard m >= 0 && m <= 999 && s >= 0 && s < 60 else { return nil }
    return m * 60 + s
}

func cleanLocalMediaTitle(_ raw: String) -> String {
    var t = raw
        .replacingOccurrences(of: "\u{00A0}", with: " ")
        .replacingOccurrences(of: "\u{200B}", with: "")
        .replacingOccurrences(of: "\u{200C}", with: "")
        .replacingOccurrences(of: "\u{200D}", with: "")
        .replacingOccurrences(of: "\u{FEFF}", with: "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    if t.isEmpty || isGenericOrUtilityWindowTitle(t) { return "" }

    var hadLocalHint = false
    if let r = t.range(of: "\\s+[—\\-]\\s+(?:~?/|[A-Za-z]:[\\\\/]).+$", options: .regularExpression) {
        t.removeSubrange(r)
        t = t.trimmingCharacters(in: .whitespacesAndNewlines)
        hadLocalHint = true
    }
    if let r = t.range(of: "\\s*[-_—|]\\s*(?:IINA|VLC(?:\\s+media\\s+player)?|QuickTime(?:\\s+Player)?|Infuse|mpv)\\s*$", options: [.regularExpression, .caseInsensitive]) {
        t.removeSubrange(r)
        t = t.trimmingCharacters(in: .whitespacesAndNewlines)
        hadLocalHint = true
    }
    let extPat = "\\.(?:mp4|mkv|avi|mov|rmvb|rm|flv|wmv|webm|m4v|m2ts|mts|ts|mpg|mpeg|vob|3gp|ogv|f4v|asf|divx|iso|flac|mp3|m4a|aac|wav|opus|ogg)$"
    if let r = t.range(of: extPat, options: [.regularExpression, .caseInsensitive]) {
        t.removeSubrange(r)
        t = t.trimmingCharacters(in: .whitespacesAndNewlines)
        hadLocalHint = true
    }
    let techCore = "(?:HD|BD)?(?:2160|1080|720|480)[pi]|4K|8K|Blu-?Ray|BDRip|BDMV|WEB-?DL|WEBRip|HDTV|HDRip|DVDRip|REMUX|x264|x265|H\\.?264|H\\.?265|HEVC|AVC|AAC|AC3|DTS|DDP\\d(?:\\.\\d)?|FLAC|10bit|8bit|HDR10?\\+?|DoVi|60fps|24fps|国语中字|中英双字|中英双字幕|国英双语|双语字幕|简繁中字|简繁字幕|内封字幕|特效字幕"
    let bracketPat = "(?:\\s*[\\[【(（]\\s*(?:[^\\]】)）]*\\b(?:\(techCore))\\b[^\\]】)）]*|(?:\(techCore)))\\s*[\\]】)）]\\s*)+$"
    if let r = t.range(of: bracketPat, options: [.regularExpression, .caseInsensitive]) {
        let candidate = String(t[..<r.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
        if !candidate.isEmpty {
            t = candidate
            hadLocalHint = true
        }
    }
    let techTailPat = "[.\\s_\\-]+(?:\(techCore))(?:[.\\s_\\-].*)?$"
    if let r = t.range(of: techTailPat, options: [.regularExpression, .caseInsensitive]) {
        let head = String(t[..<r.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
        let hasHan = head.range(of: "\\p{Han}", options: .regularExpression) != nil
        if !head.isEmpty && (hasHan || head.count >= 2) {
            t = head
            hadLocalHint = true
        }
    }
    if !t.contains(" ") {
        let hasEpDot = t.range(of: "\\.(?:S\\d+E\\d+|EP?\\d+|第\\s*\\d+\\s*[集期话回章部])", options: [.regularExpression, .caseInsensitive]) != nil
        if hadLocalHint || hasEpDot {
            t = t.replacingOccurrences(
                of: "(?<=[^\\s.]{2})\\.(?=[^\\s.])|(?<=[^\\s.])\\.(?=[^\\s.]{2})",
                with: " ",
                options: .regularExpression
            )
            t = t.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
        }
    }
    t = t.trimmingCharacters(in: CharacterSet(charactersIn: "-_—. "))
    if isGenericOrUtilityWindowTitle(t) { return "" }
    return t
}

func matchVideoApp(owner: String, title: String) -> (isVideo: Bool, ownerMatch: Bool, titleMatch: Bool) {
    if excludedNonVideoApps.contains(owner) {
        return (false, false, false)
    }
    let ownerLower = owner.lowercased()
    let titleLower = title.lowercased()
    let ownerMatch = supportedVideoApps.contains { ownerLower.contains($0) }
    let titleMatch = supportedVideoApps.contains { titleLower.contains($0) }
    return (ownerMatch || titleMatch, ownerMatch, titleMatch)
}

func getRealAXWindows() -> [CGWindowID: AXWindowMeta] {
    var result: [CGWindowID: AXWindowMeta] = [:]
    for app in NSWorkspace.shared.runningApplications {
        guard app.activationPolicy == .regular else { continue }
        // 避免无差别戳非视频应用（尤其是 Psyber 自身）的辅助功能通道，
        // 防止意外唤醒桌面端 Flutter 的 AccessibilityBridge 语义树。
        let localized = (app.localizedName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let bundleId = (app.bundleIdentifier ?? "").lowercased()
        if excludedNonVideoApps.contains(localized) ||
            localized.lowercased().contains("psyber") ||
            bundleId.contains("psyber") {
            continue
        }
        let pid = app.processIdentifier
        let appElement = AXUIElementCreateApplication(pid)
        var winRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &winRef) == .success,
           let wins = winRef as? [AXUIElement] {
            for win in wins {
                var wid: CGWindowID = 0
                if _AXUIElementGetWindow(win, &wid) == .success && wid > 0 {
                    var titleRef: CFTypeRef?
                    AXUIElementCopyAttributeValue(win, kAXTitleAttribute as CFString, &titleRef)
                    let title = (titleRef as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    var minRef: CFTypeRef?
                    AXUIElementCopyAttributeValue(win, kAXMinimizedAttribute as CFString, &minRef)
                    let minimized = (minRef as? Bool) ?? ((minRef as? NSNumber)?.boolValue ?? false)
                    result[wid] = AXWindowMeta(title: title, minimized: minimized)
                }
            }
        }
    }
    return result
}

func getAXWindowMetaForPID(_ pid: pid_t, targetWid: CGWindowID) -> (title: String?, documentUrl: String?) {
    let appElement = AXUIElementCreateApplication(pid)
    var winRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &winRef) == .success,
       let wins = winRef as? [AXUIElement] {
        for win in wins {
            var wid: CGWindowID = 0
            if _AXUIElementGetWindow(win, &wid) == .success && wid == targetWid {
                var titleRef: CFTypeRef?
                AXUIElementCopyAttributeValue(win, kAXTitleAttribute as CFString, &titleRef)
                let title = (titleRef as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                var docRef: CFTypeRef?
                AXUIElementCopyAttributeValue(win, kAXDocumentAttribute as CFString, &docRef)
                let docStr = ((docRef as? URL)?.absoluteString ?? (docRef as? String))?.trimmingCharacters(in: .whitespacesAndNewlines)
                return (
                    title: (title?.isEmpty == false) ? title : nil,
                    documentUrl: (docStr?.isEmpty == false) ? docStr : nil
                )
            }
        }
    }
    return (nil, nil)
}

func getAXTitleForPID(_ pid: pid_t, targetWid: CGWindowID) -> String? {
    return getAXWindowMetaForPID(pid, targetWid: targetWid).title
}

struct MpvSubTrackInfo {
    let id: Int
    let ffIndex: Int?
    let codec: String
    let lang: String
    let title: String
    let isExternal: Bool
    let externalFilename: String

    func toDict() -> [String: Any] {
        var d: [String: Any] = [
            "id": id,
            "codec": codec,
            "lang": lang,
            "title": title,
            "external": isExternal,
            "external_filename": externalFilename
        ]
        if let ffi = ffIndex {
            d["ff_index"] = ffi
        }
        return d
    }
}

private let mpvBitmapSubCodecs: Set<String> = [
    "hdmv_pgs_subtitle", "pgssub", "dvd_subtitle", "dvdsub",
    "dvb_subtitle", "dvbsub", "xsub", "vobsub"
]

func isMpvTextSubTrack(_ track: MpvSubTrackInfo) -> Bool {
    let codecLow = track.codec.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if !codecLow.isEmpty && mpvBitmapSubCodecs.contains(codecLow) {
        return false
    }
    if track.isExternal {
        let ext = URL(fileURLWithPath: track.externalFilename).pathExtension.lowercased()
        if ext == "sup" || ext == "idx" {
            return false
        }
    }
    return true
}

struct MpvIpcPlaybackPayload {
    let timePos: Double
    let duration: Double
    let isPaused: Bool
    let path: String
    let subDelay: Double
    let subText: String
    let secondarySubText: String
    let activeSubTrack: MpvSubTrackInfo?
    let sidDisabled: Bool
    let trackListComplete: Bool

    var hasAuthoritativeTextSub: Bool {
        if !trackListComplete {
            return false
        }
        if sidDisabled {
            return false
        }
        if let track = activeSubTrack {
            return isMpvTextSubTrack(track)
        }
        return !subText.isEmpty
    }

    func toDict() -> [String: Any] {
        var d: [String: Any] = [
            "time_pos": timePos,
            "duration": duration,
            "is_paused": isPaused,
            "path": path,
            "sub_delay": subDelay,
            "sub_text": subText,
            "secondary_sub_text": secondarySubText
        ]
        if let track = activeSubTrack {
            d["active_sub_track"] = track.toDict()
        }
        if !trackListComplete {
            d["track_list_incomplete"] = true
        }
        return d
    }
}

struct MpvTrackCacheEntry {
    let path: String
    let sidDisabled: Bool
    let activeSubTrack: MpvSubTrackInfo?
    let fetchedAt: TimeInterval
}

struct LocalPlayerPlaybackState {
    let progress: String
    let isPaused: Bool
    let mediaTitle: String
    let ipcPayload: MpvIpcPlaybackPayload?

    init(
        progress: String,
        isPaused: Bool,
        mediaTitle: String,
        ipcPayload: MpvIpcPlaybackPayload? = nil
    ) {
        self.progress = progress
        self.isPaused = isPaused
        self.mediaTitle = mediaTitle
        self.ipcPayload = ipcPayload
    }
}

final class MediaRemoteBridge {
    static let shared = MediaRemoteBridge()

    private typealias GetClientFn = @convention(c) (DispatchQueue, @escaping @convention(block) (AnyObject?) -> Void) -> Void
    private typealias ClientPidFn = @convention(c) (AnyObject) -> pid_t
    private typealias ClientBundleFn = @convention(c) (AnyObject) -> CFString?
    private typealias GetInfoFn = @convention(c) (DispatchQueue, @escaping @convention(block) ([String: Any]?) -> Void) -> Void
    private typealias GetIsPlayingFn = @convention(c) (DispatchQueue, @escaping @convention(block) (Bool) -> Void) -> Void

    private let getClient: GetClientFn?
    private let clientPid: ClientPidFn?
    private let clientBundle: ClientBundleFn?
    private let getInfo: GetInfoFn?
    private let getIsPlaying: GetIsPlayingFn?
    private let mrQueue = DispatchQueue(label: "cowatch.mediaremote", qos: .userInitiated)

    private init() {
        let handle = dlopen("/System/Library/PrivateFrameworks/MediaRemote.framework/MediaRemote", RTLD_NOW)
        if let h = handle {
            getClient = dlsym(h, "MRMediaRemoteGetNowPlayingClient").map { unsafeBitCast($0, to: GetClientFn.self) }
            clientPid = dlsym(h, "MRNowPlayingClientGetProcessIdentifier").map { unsafeBitCast($0, to: ClientPidFn.self) }
            clientBundle = dlsym(h, "MRNowPlayingClientGetBundleIdentifier").map { unsafeBitCast($0, to: ClientBundleFn.self) }
            getInfo = dlsym(h, "MRMediaRemoteGetNowPlayingInfo").map { unsafeBitCast($0, to: GetInfoFn.self) }
            getIsPlaying = dlsym(h, "MRMediaRemoteGetNowPlayingApplicationIsPlaying").map { unsafeBitCast($0, to: GetIsPlayingFn.self) }
        } else {
            getClient = nil
            clientPid = nil
            clientBundle = nil
            getInfo = nil
            getIsPlaying = nil
        }
    }

    private func normalizedFileURLString(_ raw: String) -> String {
        return normalizedFilePathForCompare(raw)
    }

    private func fetchMatchingNowPlayingInfo(targetPid: pid_t?) -> [String: Any]? {
        guard let targetPid = targetPid, targetPid > 0,
              let getClientFn = getClient,
              let getInfoFn = getInfo else {
            return nil
        }

        let clientSem = DispatchSemaphore(value: 0)
        var npPid: pid_t = 0
        var npBundle: String = ""
        getClientFn(mrQueue) { client in
            if let c = client {
                npPid = self.clientPid?(c) ?? 0
                npBundle = (self.clientBundle?(c) as String?) ?? ""
            }
            clientSem.signal()
        }
        guard clientSem.wait(timeout: .now() + 0.25) == .success else { return nil }

        let targetBundle = NSRunningApplication(processIdentifier: targetPid)?.bundleIdentifier ?? ""
        let pidMatch = (npPid > 0 && npPid == targetPid)
        let bundleMatch = (!targetBundle.isEmpty && !npBundle.isEmpty && npBundle == targetBundle)
        guard pidMatch || bundleMatch else { return nil }

        let infoSem = DispatchSemaphore(value: 0)
        var infoDict: [String: Any] = [:]
        getInfoFn(mrQueue) { info in
            if let d = info {
                infoDict = d
            }
            infoSem.signal()
        }
        guard infoSem.wait(timeout: .now() + 0.25) == .success, !infoDict.isEmpty else { return nil }
        return infoDict
    }

    /// 仅读取系统 Now Playing 标题，供 MediaRemote 进度/时长/暂停态不可靠的播放器（如飞牛播放器）兜底片名。
    /// 注意：macOS 15.4+/26 对未签名/ad-hoc 工具限制 MediaRemote，此时安全返回 nil，由 AX 语义树与缓存兜底。
    func queryNowPlayingTitle(targetPid: pid_t?) -> String? {
        guard let infoDict = fetchMatchingNowPlayingInfo(targetPid: targetPid) else {
            return nil
        }
        let mediaTitle = (infoDict["kMRMediaRemoteNowPlayingInfoTitle"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return mediaTitle.isEmpty ? nil : mediaTitle
    }

    func queryLocalPlayerState(
        targetPid: pid_t?,
        expectedDocUrl: String?,
        expectedTitle: String?
    ) -> LocalPlayerPlaybackState? {
        guard let infoDict = fetchMatchingNowPlayingInfo(targetPid: targetPid) else {
            return nil
        }

        let mediaTitle = (infoDict["kMRMediaRemoteNowPlayingInfoTitle"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let assetUrlStr: String
        if let u = infoDict["kMRMediaRemoteNowPlayingInfoAssetURL"] as? URL {
            assetUrlStr = u.absoluteString
        } else if let s = infoDict["kMRMediaRemoteNowPlayingInfoAssetURL"] as? String {
            assetUrlStr = s
        } else {
            assetUrlStr = ""
        }

        if let doc = expectedDocUrl, !doc.isEmpty {
            if !assetUrlStr.isEmpty {
                if normalizedFileURLString(doc) != normalizedFileURLString(assetUrlStr) {
                    return nil
                }
            } else if let expT = expectedTitle, !expT.isEmpty {
                let cleanExp = cleanLocalMediaTitle(expT).lowercased()
                let cleanMed = cleanLocalMediaTitle(mediaTitle).lowercased()
                if cleanMed.isEmpty || (!cleanExp.isEmpty && !cleanExp.contains(cleanMed) && !cleanMed.contains(cleanExp)) {
                    return nil
                }
            } else {
                return nil
            }
        } else if let expT = expectedTitle, !expT.isEmpty {
            let cleanExp = cleanLocalMediaTitle(expT).lowercased()
            let cleanMed = cleanLocalMediaTitle(mediaTitle).lowercased()
            let assetNameClean = assetUrlStr.isEmpty
                ? ""
                : cleanLocalMediaTitle(URL(fileURLWithPath: normalizedFileURLString(assetUrlStr)).lastPathComponent).lowercased()
            let titleOk = !cleanMed.isEmpty && (cleanExp.isEmpty || cleanExp.contains(cleanMed) || cleanMed.contains(cleanExp))
            let assetOk = !assetNameClean.isEmpty && (cleanExp.isEmpty || cleanExp.contains(assetNameClean) || assetNameClean.contains(cleanExp))
            if !titleOk && !assetOk {
                return nil
            }
        }

        let duration = (infoDict["kMRMediaRemoteNowPlayingInfoDuration"] as? NSNumber)?.doubleValue ?? 0.0
        let elapsedOpt = (infoDict["kMRMediaRemoteNowPlayingInfoElapsedTime"] as? NSNumber)?.doubleValue
        let rateOpt = (infoDict["kMRMediaRemoteNowPlayingInfoPlaybackRate"] as? NSNumber)?.doubleValue
        let timestamp = infoDict["kMRMediaRemoteNowPlayingInfoTimestamp"] as? Date

        let isPaused: Bool
        if let r = rateOpt {
            isPaused = (r <= 0.0001)
        } else if let isPlayingFn = getIsPlaying {
            let playSem = DispatchSemaphore(value: 0)
            var playing = false
            isPlayingFn(mrQueue) { p in
                playing = p
                playSem.signal()
            }
            _ = playSem.wait(timeout: .now() + 0.15)
            isPaused = !playing
        } else {
            isPaused = false
        }

        var progress = ""
        if let elapsedBase = elapsedOpt, elapsedBase >= 0 {
            var curElapsed = elapsedBase
            if !isPaused, let ts = timestamp {
                let effectiveRate = (rateOpt != nil && rateOpt! > 0.0001) ? rateOpt! : 1.0
                curElapsed += max(0.0, Date().timeIntervalSince(ts)) * effectiveRate
            }
            if duration > 0 {
                curElapsed = min(max(0.0, curElapsed), duration)
                progress = "\(formatSecondsToHMS(curElapsed)) / \(formatSecondsToHMS(duration))"
            } else {
                curElapsed = max(0.0, curElapsed)
                progress = formatSecondsToHMS(curElapsed)
            }
        }

        return LocalPlayerPlaybackState(progress: progress, isPaused: isPaused, mediaTitle: mediaTitle)
    }
}

struct IINAHistoryEntry {
    let urlPath: String
    let name: String
    let duration: Double
    let md5: String
    let playedAtEpoch: TimeInterval
}

private var iinaHistoryCache: (mtime: TimeInterval, size: UInt64, entries: [IINAHistoryEntry])? = nil

func normalizedFilePathForCompare(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if let url = URL(string: trimmed), url.isFileURL {
        return url.standardizedFileURL.path
    }
    return URL(fileURLWithPath: trimmed.removingPercentEncoding ?? trimmed).standardizedFileURL.path
}

func loadIINAHistoryEntries() -> [IINAHistoryEntry] {
    let path = NSString(string: "~/Library/Application Support/com.colliderli.iina/history.plist").expandingTildeInPath
    let fm = FileManager.default
    guard let attrs = try? fm.attributesOfItem(atPath: path),
          let mod = attrs[.modificationDate] as? Date,
          let sz = attrs[.size] as? NSNumber else {
        return []
    }
    let mtime = mod.timeIntervalSince1970
    let size = sz.uint64Value
    if let cached = iinaHistoryCache, cached.mtime == mtime && cached.size == size {
        return cached.entries
    }
    guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
          let plist = (try? PropertyListSerialization.propertyList(from: data, options: [], format: nil)) as? [String: Any],
          let objects = plist["$objects"] as? [Any],
          let top = plist["$top"] as? [String: Any] else {
        return []
    }

    func uid(_ v: Any?) -> Int? {
        guard let v = v else { return nil }
        if v is String || v is NSString || v is NSNumber || v is [Any] || v is [String: Any] || v is Data { return nil }
        let d = String(describing: v)
        guard let r = d.range(of: "value = "), let e = d[r.upperBound...].firstIndex(of: "}") else { return nil }
        return Int(d[r.upperBound..<e])
    }
    func res(_ v: Any?, depth: Int = 0) -> Any? {
        if depth > 12 { return nil }
        if let i = uid(v), i >= 0 && i < objects.count { return res(objects[i], depth: depth + 1) }
        if let s = v as? String, s == "$null" { return nil }
        return v
    }

    var out: [IINAHistoryEntry] = []
    if let root = res(top["root"]) as? [String: Any], let arr = root["NS.objects"] as? [Any] {
        for item in arr {
            guard let rec = res(item) as? [String: Any] else { continue }
            let name = (res(rec["IINAPHNme"]) as? String) ?? ""
            let dur = (res(rec["IINAPHDuration"]) as? NSNumber)?.doubleValue ?? 0.0
            let md5 = (res(rec["IINAPHMpvmd5"]) as? String) ?? ""
            var urlStr = ""
            if let uDict = res(rec["IINAPHUrl"]) as? [String: Any], let rel = res(uDict["NS.relative"]) as? String {
                urlStr = rel
            }
            var playedAt: TimeInterval = 0.0
            if let dDict = res(rec["IINAPHDate"]) as? [String: Any], let nsTime = (dDict["NS.time"] as? NSNumber)?.doubleValue {
                playedAt = Date(timeIntervalSinceReferenceDate: nsTime).timeIntervalSince1970
            }
            if dur > 0 || !urlStr.isEmpty || !name.isEmpty {
                out.append(IINAHistoryEntry(
                    urlPath: urlStr.isEmpty ? "" : normalizedFilePathForCompare(urlStr),
                    name: name,
                    duration: dur,
                    md5: md5,
                    playedAtEpoch: playedAt
                ))
            }
        }
    }
    iinaHistoryCache = (mtime: mtime, size: size, entries: out)
    return out
}

func getIINAHistoryMeta(docUrl: String?, title: String?) -> IINAHistoryEntry? {
    let entries = loadIINAHistoryEntries()
    guard !entries.isEmpty else { return nil }
    if let doc = docUrl, !doc.isEmpty {
        let targetPath = normalizedFilePathForCompare(doc)
        let urlMatches = entries.filter { !$0.urlPath.isEmpty && $0.urlPath == targetPath }
        if let hit = urlMatches.max(by: { $0.playedAtEpoch < $1.playedAtEpoch }) {
            return hit
        }
    }
    if let t = title, !t.isEmpty {
        let cleanT = cleanLocalMediaTitle(t).lowercased()
        let titleMatches = entries.filter {
            $0.name == t || (!cleanT.isEmpty && cleanLocalMediaTitle($0.name).lowercased() == cleanT)
        }
        if let hit = titleMatches.max(by: { $0.playedAtEpoch < $1.playedAtEpoch }) {
            return hit
        }
    }
    return nil
}

func getIINAWatchLaterStart(md5: String, minMtimeEpoch: TimeInterval) -> Double? {
    guard !md5.isEmpty else { return nil }
    let path = NSString(string: "~/Library/Application Support/com.colliderli.iina/watch_later/\(md5)").expandingTildeInPath
    let fm = FileManager.default
    guard fm.fileExists(atPath: path),
          let attrs = try? fm.attributesOfItem(atPath: path),
          let mod = attrs[.modificationDate] as? Date else {
        return nil
    }
    if minMtimeEpoch > 0 && mod.timeIntervalSince1970 + 5.0 < minMtimeEpoch {
        return nil
    }
    guard let content = try? String(contentsOfFile: path, encoding: .utf8) else { return nil }
    for line in content.components(separatedBy: .newlines) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("start="), let val = Double(trimmed.dropFirst(6)) {
            return val >= 0 ? val : nil
        }
    }
    return nil
}

func isIINAPausedViaAXMenuBar(pid: pid_t) -> Bool? {
    guard pid > 0 else { return nil }
    let appEl = AXUIElementCreateApplication(pid)
    var mbRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appEl, kAXMenuBarAttribute as CFString, &mbRef) == .success,
          let mb = mbRef else {
        return nil
    }
    let menuBar = mb as! AXUIElement
    for item in getAXChildren(menuBar) {
        let menuTitle = getAXStringAttr(item, kAXTitleAttribute).lowercased()
        if menuTitle == "回放" || menuTitle == "播放" || menuTitle == "playback" {
            for sub in getAXChildren(item) {
                if let firstItem = getAXChildren(sub).first {
                    let firstTitle = getAXStringAttr(firstItem, kAXTitleAttribute).lowercased()
                    if firstTitle == "继续" || firstTitle == "播放" || firstTitle == "resume" || firstTitle == "play" {
                        return true
                    }
                    if firstTitle == "暂停" || firstTitle == "pause" {
                        return false
                    }
                }
            }
        }
    }
    return nil
}

func discoverIINAMpvSocketPaths() -> [String] {
    var paths: [String] = []
    if let defaults = UserDefaults(suiteName: "com.colliderli.iina") {
        for key in ["userOptions", "mpvOptions"] {
            if let pairs = defaults.array(forKey: key) as? [[Any]] {
                for pair in pairs where pair.count >= 2 {
                    var k = String(describing: pair[0]).trimmingCharacters(in: .whitespacesAndNewlines)
                    if k.hasPrefix("--") { k = String(k.dropFirst(2)) }
                    let v = String(describing: pair[1]).trimmingCharacters(in: .whitespacesAndNewlines)
                    if k == "input-ipc-server" && !v.isEmpty {
                        let expanded = (v as NSString).expandingTildeInPath
                        if !paths.contains(expanded) { paths.append(expanded) }
                    }
                }
            }
        }
    }
    for fallback in ["/tmp/cowatch-iina.sock", "/tmp/iina-socket", "/tmp/mpv-socket"] {
        if !paths.contains(fallback) { paths.append(fallback) }
    }
    return paths
}

func queryMpvIpcPlaybackState(
    expectedDocUrl: String?,
    expectedTitle: String? = nil,
    includeTrackList: Bool = true,
    cachedTrack: MpvTrackCacheEntry? = nil
) -> LocalPlayerPlaybackState? {
    let fm = FileManager.default
    let candidates = discoverIINAMpvSocketPaths().filter { fm.fileExists(atPath: $0) }
    guard !candidates.isEmpty else { return nil }

    for sockPath in candidates {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        if fd < 0 { continue }
        defer { close(fd) }

        var tv = timeval(tv_sec: 0, tv_usec: 60_000)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let maxLen = MemoryLayout.size(ofValue: addr.sun_path)
        let utf8 = Array(sockPath.utf8CString)
        guard utf8.count <= maxLen else { continue }
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: maxLen) { dst in
                for (i, ch) in utf8.enumerated() { dst[i] = ch }
            }
        }
        let addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
        let connRes = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                connect(fd, sa, addrLen)
            }
        }
        if connRes != 0 { continue }

        var cmdStr = "{\"command\":[\"get_property\",\"time-pos\"],\"request_id\":1}\n"
            + "{\"command\":[\"get_property\",\"duration\"],\"request_id\":2}\n"
            + "{\"command\":[\"get_property\",\"pause\"],\"request_id\":3}\n"
            + "{\"command\":[\"get_property\",\"path\"],\"request_id\":4}\n"
            + "{\"command\":[\"get_property\",\"media-title\"],\"request_id\":5}\n"
            + "{\"command\":[\"get_property\",\"sub-text\"],\"request_id\":6}\n"
            + "{\"command\":[\"get_property\",\"secondary-sub-text\"],\"request_id\":7}\n"
            + "{\"command\":[\"get_property\",\"sub-delay\"],\"request_id\":8}\n"
        if includeTrackList {
            cmdStr += "{\"command\":[\"get_property\",\"sid\"],\"request_id\":9}\n"
                + "{\"command\":[\"get_property\",\"track-list\"],\"request_id\":10}\n"
        }
        guard let cmdData = cmdStr.data(using: .utf8) else { continue }
        let sent = cmdData.withUnsafeBytes { rawBuf -> Int in
            guard let base = rawBuf.baseAddress else { return -1 }
            return Darwin.write(fd, base, cmdData.count)
        }
        if sent <= 0 { continue }

        var collected = Data()
        var buf = [UInt8](repeating: 0, count: 16384)
        let deadline = Date().timeIntervalSince1970 + (includeTrackList ? 0.30 : 0.16)
        let expectedRequestIds = includeTrackList ? 10 : 8
        var receivedRequestIds = Set<Int>()
        var parsedOffset = 0
        while Date().timeIntervalSince1970 < deadline {
            let n = Darwin.read(fd, &buf, buf.count)
            if n == 0 { break }
            if n < 0 {
                if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)
                    && Date().timeIntervalSince1970 < deadline {
                    continue
                }
                break
            }
            collected.append(contentsOf: buf[0..<n])
            // 仅按完整换行符切分，避免 track-list 较大时拆包导致提前退出
            while let nlIdx = collected[parsedOffset...].firstIndex(of: UInt8(ascii: "\n")) {
                let lineData = collected[parsedOffset..<nlIdx]
                parsedOffset = collected.index(after: nlIdx)
                if !lineData.isEmpty,
                   let obj = (try? JSONSerialization.jsonObject(with: Data(lineData))) as? [String: Any],
                   let rid = obj["request_id"] as? Int {
                    receivedRequestIds.insert(rid)
                }
            }
            if receivedRequestIds.count >= expectedRequestIds {
                break
            }
        }
        guard let text = String(data: collected, encoding: .utf8), !text.isEmpty else { continue }

        var timePos: Double? = nil
        var duration: Double = 0.0
        var isPaused = false
        var mpvPath = ""
        var mediaTitle = ""
        var subText = ""
        var secondarySubText = ""
        var subDelay: Double = 0.0
        var sidDisabled = false
        var selectedSid: Int? = nil
        var rawTrackList: [[String: Any]] = []
        for line in text.components(separatedBy: .newlines) where !line.isEmpty {
            guard let ld = line.data(using: .utf8),
                  let obj = (try? JSONSerialization.jsonObject(with: ld)) as? [String: Any],
                  (obj["error"] as? String) == "success",
                  let rid = obj["request_id"] as? Int else {
                continue
            }
            switch rid {
            case 1: timePos = (obj["data"] as? NSNumber)?.doubleValue
            case 2: duration = (obj["data"] as? NSNumber)?.doubleValue ?? 0.0
            case 3: isPaused = (obj["data"] as? Bool) ?? ((obj["data"] as? NSNumber)?.boolValue ?? false)
            case 4: mpvPath = (obj["data"] as? String) ?? ""
            case 5: mediaTitle = (obj["data"] as? String) ?? ""
            case 6: subText = ((obj["data"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            case 7: secondarySubText = ((obj["data"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            case 8: subDelay = (obj["data"] as? NSNumber)?.doubleValue ?? 0.0
            case 9:
                if let rawSid = obj["data"] {
                    if let num = rawSid as? NSNumber {
                        if CFGetTypeID(num) == CFBooleanGetTypeID() {
                            if !num.boolValue { sidDisabled = true }
                        } else if num.intValue > 0 {
                            selectedSid = num.intValue
                        }
                    } else if let s = rawSid as? String {
                        let low = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                        if low == "no" || low == "false" {
                            sidDisabled = true
                        } else if let parsedId = Int(low), parsedId > 0 {
                            selectedSid = parsedId
                        }
                    }
                }
            case 10:
                if let list = obj["data"] as? [[String: Any]] {
                    rawTrackList = list
                }
            default: break
            }
        }
        if let doc = expectedDocUrl, !doc.isEmpty {
            if mpvPath.isEmpty || normalizedFilePathForCompare(doc) != normalizedFilePathForCompare(mpvPath) {
                continue
            }
        } else if let expT = expectedTitle, !expT.isEmpty {
            let cleanExp = cleanLocalMediaTitle(expT).lowercased()
            let cleanMed = cleanLocalMediaTitle(mediaTitle).lowercased()
            let pathNameClean = mpvPath.isEmpty
                ? ""
                : cleanLocalMediaTitle(URL(fileURLWithPath: normalizedFilePathForCompare(mpvPath)).lastPathComponent).lowercased()
            let titleOk = !cleanMed.isEmpty && (cleanExp.isEmpty || cleanExp.contains(cleanMed) || cleanMed.contains(cleanExp))
            let pathOk = !pathNameClean.isEmpty && (cleanExp.isEmpty || cleanExp.contains(pathNameClean) || pathNameClean.contains(cleanExp))
            if !titleOk && !pathOk {
                continue
            }
        }
        if let tp = timePos, tp >= 0 {
            var activeSubTrack: MpvSubTrackInfo? = nil
            var trackListComplete = false
            if includeTrackList {
                trackListComplete = receivedRequestIds.contains(10) || (receivedRequestIds.contains(9) && sidDisabled)
                if !sidDisabled && !rawTrackList.isEmpty {
                    let subTracks = rawTrackList.filter { (($0["type"] as? String) ?? "") == "sub" }
                    var chosen: [String: Any]? = nil
                    if let wantId = selectedSid {
                        chosen = subTracks.first { (($0["id"] as? NSNumber)?.intValue ?? -1) == wantId }
                    }
                    if chosen == nil {
                        // 优先主字幕轨（main-selection == 1），再回退任意 selected == true 的字幕轨
                        chosen = subTracks.first {
                            (($0["selected"] as? Bool) == true) && ((($0["main-selection"] as? NSNumber)?.intValue ?? 0) == 1)
                        } ?? subTracks.first { ($0["selected"] as? Bool) == true }
                    }
                    if let tr = chosen, let tid = (tr["id"] as? NSNumber)?.intValue {
                        let ffIdx = (tr["ff-index"] as? NSNumber)?.intValue
                        let codec = (tr["codec"] as? String) ?? ""
                        let lang = (tr["lang"] as? String) ?? ""
                        let title = (tr["title"] as? String) ?? ""
                        let isExt = (tr["external"] as? Bool) ?? false
                        let extFile = (tr["external-filename"] as? String) ?? ""
                        activeSubTrack = MpvSubTrackInfo(
                            id: tid,
                            ffIndex: ffIdx,
                            codec: codec,
                            lang: lang,
                            title: title,
                            isExternal: isExt,
                            externalFilename: extFile
                        )
                    }
                }
            } else if let cached = cachedTrack, !mpvPath.isEmpty, cached.path == mpvPath {
                sidDisabled = cached.sidDisabled
                activeSubTrack = cached.activeSubTrack
                trackListComplete = true
            }
            let prog = duration > 0
                ? "\(formatSecondsToHMS(tp)) / \(formatSecondsToHMS(duration))"
                : formatSecondsToHMS(tp)
            let payload = MpvIpcPlaybackPayload(
                timePos: tp,
                duration: duration,
                isPaused: isPaused,
                path: mpvPath,
                subDelay: subDelay,
                subText: subText,
                secondarySubText: secondarySubText,
                activeSubTrack: activeSubTrack,
                sidDisabled: sidDisabled,
                trackListComplete: trackListComplete
            )
            return LocalPlayerPlaybackState(
                progress: prog,
                isPaused: isPaused,
                mediaTitle: mediaTitle,
                ipcPayload: payload
            )
        }
    }
    return nil
}

func isIQIYIApp(_ owner: String) -> Bool {
    let lower = owner.lowercased()
    return owner.contains("爱奇艺") || lower.contains("iqiyi") || lower.contains("qiyi")
}

func isMGTVApp(_ owner: String) -> Bool {
    let lower = owner.lowercased()
    return owner.contains("芒果") || lower.contains("mgtv") || lower.contains("mango") || lower.contains("hunantv")
}

func isTencentVideoApp(_ owner: String) -> Bool {
    let lower = owner.lowercased()
    return owner.contains("腾讯视频") || lower.contains("tencentvideo") || lower.contains("tenvideo")
}

func isFeiniuPlayerApp(_ owner: String) -> Bool {
    return owner.contains("飞牛播放器")
}

struct FeiniuPlayerMeta {
    let episodeTitle: String
    let progress: String
}

/// 解析飞牛播放器（iPad Flutter 版）AX 语义树中的片名与进度。
/// 控制栏自动隐藏时 Flutter 会移除覆盖层节点，此时返回 nil 并回退到 MediaRemote 标题兜底。
func getFeiniuPlayerAXMeta(pid: pid_t, targetWid: CGWindowID? = nil) -> FeiniuPlayerMeta? {
    let appElement = AXUIElementCreateApplication(pid)
    var winRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &winRef) == .success,
          let wins = winRef as? [AXUIElement], !wins.isEmpty else {
        return nil
    }

    var targetWin: AXUIElement? = nil
    if let tw = targetWid {
        for win in wins {
            var wid: CGWindowID = 0
            if _AXUIElementGetWindow(win, &wid) == .success && wid == tw {
                targetWin = win
                break
            }
        }
    } else {
        targetWin = wins.first
    }
    guard let win = targetWin else { return nil }

    let exactProgRe = try? NSRegularExpression(
        pattern: #"^(\d{1,2}[:：]\d{2}(?:[:：]\d{2})?)\s*/\s*(\d{1,2}[:：]\d{2}(?:[:：]\d{2})?)$"#
    )
    var progress = ""
    var titleCandidates: [(text: String, y: CGFloat)] = []
    var visited = 0

    func walk(_ el: AXUIElement, depth: Int) {
        if visited >= 160 || depth > 12 { return }
        visited += 1

        let role = getAXStringAttr(el, kAXRoleAttribute)
        if role == "AXStaticText" {
            let desc = normalizeAXDisplayText(getAXStringAttr(el, kAXDescriptionAttribute))
            let title = normalizeAXDisplayText(getAXStringAttr(el, kAXTitleAttribute))
            let val = normalizeAXDisplayText(getAXStringAttr(el, kAXValueAttribute))
            let text = !desc.isEmpty ? desc : (!title.isEmpty ? title : val)
            if !text.isEmpty {
                let ns = text as NSString
                if let m = exactProgRe?.firstMatch(in: text, options: [], range: NSRange(location: 0, length: ns.length)) {
                    let curRaw = ns.substring(with: m.range(at: 1))
                    let totRaw = ns.substring(with: m.range(at: 2))
                    if let curS = parseClockTimestampToSeconds(curRaw),
                       let totS = parseClockTimestampToSeconds(totRaw),
                       totS > 0 && curS <= totS {
                        progress = "\(formatSecondsToHMS(Double(curS))) / \(formatSecondsToHMS(Double(totS)))"
                    }
                } else if !isGenericOrUtilityWindowTitle(text) {
                    let range = NSRange(text.startIndex..<text.endIndex, in: text)
                    let isNoise = sharedTitleNoiseRegex?.firstMatch(in: text, range: range) != nil
                    if !isNoise && !isSharedSubtitleNoise(text) {
                        let y = getAXRect(el)?.origin.y ?? CGFloat.greatestFiniteMagnitude
                        titleCandidates.append((text: text, y: y))
                    }
                }
            }
            return
        }

        if depth < 12 {
            for child in getAXChildren(el) {
                if visited >= 160 { break }
                walk(child, depth: depth + 1)
            }
        }
    }

    walk(win, depth: 0)
    // 仅在窗口内确认存在播放进度条文本时才采信 AX 片名，避免误把资源库/首页标题当作正在播放的影视
    guard !progress.isEmpty else { return nil }
    let bestTitle = titleCandidates.min(by: { $0.y < $1.y })?.text ?? ""
    return FeiniuPlayerMeta(episodeTitle: bestTitle, progress: progress)
}

func resolveFeiniuTitle(pid: pid_t, targetWid: CGWindowID? = nil) -> (title: String, progress: String) {
    let axMeta = getFeiniuPlayerAXMeta(pid: pid, targetWid: targetWid)
    if let meta = axMeta, !meta.episodeTitle.isEmpty {
        return (title: meta.episodeTitle, progress: meta.progress)
    }
    let mrRaw = MediaRemoteBridge.shared.queryNowPlayingTitle(targetPid: pid) ?? ""
    let mrClean = isGenericOrUtilityWindowTitle(mrRaw) ? "" : mrRaw
    return (title: mrClean, progress: axMeta?.progress ?? "")
}

func getAXStringAttr(_ el: AXUIElement, _ attr: String) -> String {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success else { return "" }
    return (ref as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
}

func getAXValueAsString(_ el: AXUIElement, _ attr: String) -> String {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success else { return "" }
    if let s = ref as? String {
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let n = ref as? NSNumber {
        return n.stringValue
    }
    return ""
}

func getAXRect(_ el: AXUIElement) -> CGRect? {
    var posRef: CFTypeRef?
    var szRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &szRef) == .success,
          let pv = posRef, let sv = szRef else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard CFGetTypeID(pv) == AXValueGetTypeID(),
          CFGetTypeID(sv) == AXValueGetTypeID(),
          AXValueGetValue((pv as! AXValue), .cgPoint, &pt),
          AXValueGetValue((sv as! AXValue), .cgSize, &sz) else {
        return nil
    }
    return CGRect(origin: pt, size: sz)
}

func normalizeAXDisplayText(_ raw: String) -> String {
    let cleaned = raw
        .replacingOccurrences(of: "\u{00A0}", with: " ")
        .replacingOccurrences(of: "\u{200B}", with: "")
        .replacingOccurrences(of: "\u{200C}", with: "")
        .replacingOccurrences(of: "\u{200D}", with: "")
        .replacingOccurrences(of: "\u{FEFF}", with: "")
    return cleaned
        .components(separatedBy: .whitespacesAndNewlines)
        .filter { !$0.isEmpty }
        .joined(separator: " ")
}

func getAXDOMClasses(_ el: AXUIElement) -> [String] {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, "AXDOMClassList" as CFString, &ref) == .success else { return [] }
    return (ref as? [String]) ?? []
}

func getAXChildren(_ el: AXUIElement) -> [AXUIElement] {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &ref) == .success else { return [] }
    return (ref as? [AXUIElement]) ?? []
}

func getIQIYIPlayerTitleFromAX(pid: pid_t, targetWid: CGWindowID? = nil) -> String? {
    let appElement = AXUIElementCreateApplication(pid)
    var winRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &winRef) == .success,
          let wins = winRef as? [AXUIElement], !wins.isEmpty else {
        return nil
    }

    // 优先匹配指定窗口，若为小窗模式则回退到同进程带 WebArea 的播放器主窗
    var orderedWins: [AXUIElement] = []
    if let tw = targetWid {
        for win in wins {
            var wid: CGWindowID = 0
            if _AXUIElementGetWindow(win, &wid) == .success && wid == tw {
                orderedWins.append(win)
            }
        }
    }
    for win in wins {
        if !orderedWins.contains(where: { CFEqual($0, win) }) {
            orderedWins.append(win)
        }
    }

    func findNode(_ el: AXUIElement, depth: Int, maxDepth: Int, match: (AXUIElement) -> Bool) -> AXUIElement? {
        if match(el) { return el }
        if depth >= maxDepth { return nil }
        for child in getAXChildren(el) {
            if let found = findNode(child, depth: depth + 1, maxDepth: maxDepth, match: match) {
                return found
            }
        }
        return nil
    }

    for win in orderedWins {
        guard let webArea = findNode(win, depth: 0, maxDepth: 8, match: {
            getAXStringAttr($0, kAXRoleAttribute) == "AXWebArea"
        }) else {
            continue
        }
        guard let configRoot = findNode(webArea, depth: 0, maxDepth: 10, match: { el in
            let classes = getAXDOMClasses(el)
            return classes.contains { $0 == "configContent" || $0.hasPrefix("configPage_configContent") }
        }) else {
            continue
        }

        var dramaTitle = ""
        var currentEpisode = ""
        var fallbackEpisodeLabel = ""
        var inEpisodesSection = false
        var lastEpisodeLabel = ""
        var visited = 0
        var shouldStop = false

        let skipBadges: Set<String> = [
            "速看", "详情", "分", "加追", "下载", "分享", "VIP", "独播", "全网独播",
            "首播", "预告", "热播", "限免", "选集", "免费", "全部内容", "精彩短视频", "猜你喜欢"
        ]
        let episodeKeywords: Set<String> = [
            "正片", "花絮", "加更版", "抢先版", "抢鲜版", "会员版", "SVIP版", "VIP版", "纯享版"
        ]

        func isEpisodeLabel(_ text: String) -> Bool {
            if text.range(of: "^\\d{1,4}$", options: .regularExpression) != nil { return true }
            if text.range(of: "^第\\s*\\d{1,4}\\s*[集期话回章部]$", options: .regularExpression) != nil { return true }
            if text.range(of: "^(?:EP|E)\\s*\\d{1,4}$|^S\\d{1,2}\\s*E\\d{1,4}$", options: [.regularExpression, .caseInsensitive]) != nil {
                return true
            }
            return episodeKeywords.contains(text)
        }

        func walk(_ el: AXUIElement) {
            if shouldStop || visited >= 400 { return }
            visited += 1

            let classes = getAXDOMClasses(el)
            if classes.contains(where: { $0.hasPrefix("videolist_") || $0.hasPrefix("videoListItem_") }) {
                return
            }

            if inEpisodesSection && classes.contains(where: { $0 == "tvg-playing-icon" || $0.hasPrefix("playingIcon_") }) {
                if isEpisodeLabel(lastEpisodeLabel) {
                    currentEpisode = lastEpisodeLabel
                    shouldStop = true
                } else if fallbackEpisodeLabel.isEmpty && !lastEpisodeLabel.isEmpty {
                    // 分篇章选集（如 "1-6"）同样带播放中图标，只能兜底，不能当成最终集数
                    fallbackEpisodeLabel = lastEpisodeLabel
                }
                return
            }

            if classes.contains(where: { $0.hasPrefix("superAlbumMenuController_title") || $0.hasPrefix("episodes_") }) {
                inEpisodesSection = true
            }

            let role = getAXStringAttr(el, kAXRoleAttribute)
            if role == "AXStaticText" {
                let text = normalizeAXDisplayText(getAXValueAsString(el, kAXValueAttribute))
                if !text.isEmpty {
                    if text == "精彩短视频" || text == "猜你喜欢" || text == "全部内容" {
                        shouldStop = true
                        return
                    }
                    if text == "选集" {
                        inEpisodesSection = true
                    } else if !inEpisodesSection {
                        let isPureNumber = text.range(of: "^\\d+(?:\\.\\d+)?$", options: .regularExpression) != nil
                        if dramaTitle.isEmpty && !skipBadges.contains(text) && !isPureNumber && text.count >= 1 {
                            dramaTitle = text
                        }
                    } else {
                        let isEpisodeNoise = skipBadges.contains(text)
                            || text.hasSuffix("集全")
                            || text.hasPrefix("查看全部")
                            || text.hasPrefix("更新至")
                        if !isEpisodeNoise {
                            lastEpisodeLabel = text
                        }
                    }
                }
            }

            for child in getAXChildren(el) {
                if shouldStop { break }
                walk(child)
            }
        }

        walk(configRoot)
        if !dramaTitle.isEmpty {
            let episode = currentEpisode.isEmpty ? fallbackEpisodeLabel : currentEpisode
            if !episode.isEmpty {
                let isDigits = episode.range(of: "^\\d{1,4}$", options: .regularExpression) != nil
                return isDigits ? "\(dramaTitle) 第\(episode)集" : "\(dramaTitle) \(episode)"
            }
            return dramaTitle
        }
    }
    return nil
}

func getMGTVPlayerTitleFromAX(pid: pid_t, targetWid: CGWindowID? = nil) -> (episodeTitle: String, dramaName: String)? {
    let appElement = AXUIElementCreateApplication(pid)
    var winRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &winRef) == .success,
          let wins = winRef as? [AXUIElement], !wins.isEmpty else {
        return nil
    }

    func isMGTVControlNoise(_ text: String) -> Bool {
        let lower = text.lowercased()
        let exactNoise: Set<String> = [
            "/", "-", "|", "window", "小窗", "芒果tv", "芒果", "mgtv",
            "倍速", "选集", "弹幕", "正在播放", "跳过广告", "广告", "加载中", "缓冲中",
            "hdr", "sdr", "4k", "1080p", "1080p sdr", "720p", "480p", "蓝光", "超清", "高清", "标清"
        ]
        if exactNoise.contains(lower) { return true }
        if text.range(of: "^\\d{1,2}:\\d{2}(?::\\d{2})?$", options: .regularExpression) != nil { return true }
        if text.range(of: "^\\d+(?:\\.\\d+)?x$", options: [.regularExpression, .caseInsensitive]) != nil { return true }
        if text.range(of: "^\\d+$", options: .regularExpression) != nil { return true }
        return false
    }

    func extractMGTVWindowMeta(_ win: AXUIElement) -> (episodeTitle: String, dramaName: String)? {
        let winRect = getAXRect(win)
        var seenShadowTop = false
        var shadowTopRect: CGRect? = nil
        var topBarTitle = ""

        func scanTopBar(_ el: AXUIElement, depth: Int) {
            if !topBarTitle.isEmpty || depth > 2 { return }
            let role = getAXStringAttr(el, kAXRoleAttribute)
            if role == "AXWebArea" || role == "AXScrollArea" { return }

            if depth > 0 {
                if role == "AXImage" {
                    let desc = getAXStringAttr(el, kAXDescriptionAttribute).lowercased()
                    if desc == "shadow top" || desc == "shadow_top" {
                        seenShadowTop = true
                        shadowTopRect = getAXRect(el)
                    }
                } else if role == "AXStaticText" {
                    let rawVal = getAXValueAsString(el, kAXValueAttribute)
                    let rawText = rawVal.isEmpty ? getAXStringAttr(el, kAXTitleAttribute) : rawVal
                    let text = normalizeAXDisplayText(rawText)
                    if !text.isEmpty && !isMGTVControlNoise(text) {
                        let tr = getAXRect(el)
                        if seenShadowTop {
                            if let sr = shadowTopRect, let r = tr {
                                if r.midY >= sr.minY - 24 && r.midY <= sr.maxY + 24 {
                                    topBarTitle = text
                                    return
                                }
                            } else if tr == nil || winRect == nil || tr!.midY < winRect!.minY + min(150, winRect!.height * 0.25) {
                                topBarTitle = text
                                return
                            }
                        } else if let wr = winRect, let r = tr {
                            if r.midY < wr.minY + min(140, wr.height * 0.25) && r.minX >= wr.minX + 60 {
                                topBarTitle = text
                                return
                            }
                        }
                    }
                }
            }

            if depth < 2 {
                for child in getAXChildren(el) {
                    if !topBarTitle.isEmpty { break }
                    scanTopBar(child, depth: depth + 1)
                }
            }
        }

        scanTopBar(win, depth: 0)

        var sidebarWebArea: AXUIElement? = nil
        var webSearchVisited = 0
        func findWebArea(_ el: AXUIElement, depth: Int) {
            if sidebarWebArea != nil || depth > 6 || webSearchVisited >= 60 { return }
            webSearchVisited += 1
            if getAXStringAttr(el, kAXRoleAttribute) == "AXWebArea" {
                let desc = getAXStringAttr(el, kAXDescriptionAttribute)
                if desc.contains("侧栏") || sidebarWebArea == nil {
                    sidebarWebArea = el
                    if desc.contains("侧栏") { return }
                }
            }
            for child in getAXChildren(el) {
                findWebArea(child, depth: depth + 1)
                if let found = sidebarWebArea, getAXStringAttr(found, kAXDescriptionAttribute).contains("侧栏") {
                    break
                }
            }
        }
        findWebArea(win, depth: 0)

        var sidebarDrama = ""
        var sidebarEpisode = ""
        if let webArea = sidebarWebArea {
            let skipBadges: Set<String> = ["VIP", "SVIP", "独播", "全网独播", "限免", "下载", "预告", "热播", "免费"]
            var headingVisited = 0
            func findHeading(_ el: AXUIElement, depth: Int) {
                if !sidebarDrama.isEmpty || depth > 4 || headingVisited >= 40 { return }
                headingVisited += 1
                if getAXStringAttr(el, kAXRoleAttribute) == "AXHeading" {
                    let level = getAXValueAsString(el, kAXValueAttribute)
                    if level.isEmpty || level == "1" {
                        var hTitle = normalizeAXDisplayText(getAXStringAttr(el, kAXTitleAttribute))
                        if hTitle.isEmpty {
                            for child in getAXChildren(el) {
                                if getAXStringAttr(child, kAXRoleAttribute) == "AXStaticText" {
                                    let t = normalizeAXDisplayText(getAXValueAsString(child, kAXValueAttribute))
                                    if !t.isEmpty && !skipBadges.contains(t.uppercased()) && !skipBadges.contains(t) {
                                        hTitle = t
                                        break
                                    }
                                }
                            }
                        }
                        if !hTitle.isEmpty && !isMGTVControlNoise(hTitle) {
                            sidebarDrama = hTitle
                            return
                        }
                    }
                }
                for child in getAXChildren(el) {
                    if !sidebarDrama.isEmpty { break }
                    findHeading(child, depth: depth + 1)
                }
            }
            findHeading(webArea, depth: 0)

            if topBarTitle.isEmpty {
                var epVisited = 0
                var stopEpWalk = false
                func findFocusedEpisode(_ el: AXUIElement, depth: Int) {
                    if !sidebarEpisode.isEmpty || stopEpWalk || depth > 8 || epVisited >= 160 { return }
                    epVisited += 1
                    let role = getAXStringAttr(el, kAXRoleAttribute)
                    if role == "AXHeading" {
                        let headingText = normalizeAXDisplayText(getAXStringAttr(el, kAXTitleAttribute))
                        if headingText == "小编热推" || headingText == "看了还会看" {
                            stopEpWalk = true
                            return
                        }
                    }
                    let classes = getAXDOMClasses(el)
                    if classes.contains("u-card-focus") || classes.contains("m-card-cols-focus") || classes.contains("focus") {
                        for child in getAXChildren(el) {
                            let cRole = getAXStringAttr(child, kAXRoleAttribute)
                            if cRole == "AXLink" {
                                let cClasses = getAXDOMClasses(child)
                                if cClasses.contains("txt") || classes.contains("focus") {
                                    for sub in getAXChildren(child) where getAXStringAttr(sub, kAXRoleAttribute) == "AXStaticText" {
                                        let t = normalizeAXDisplayText(getAXValueAsString(sub, kAXValueAttribute))
                                        if !t.isEmpty && t != "正在播放" && !skipBadges.contains(t.uppercased()) && !skipBadges.contains(t) {
                                            let isDigits = t.range(of: "^\\d{1,4}$", options: .regularExpression) != nil
                                            sidebarEpisode = isDigits ? "第\(t)集" : t
                                            return
                                        }
                                    }
                                    let linkTitle = normalizeAXDisplayText(getAXStringAttr(child, kAXTitleAttribute))
                                        .replacingOccurrences(of: " 正在播放", with: "")
                                        .trimmingCharacters(in: .whitespacesAndNewlines)
                                    if !linkTitle.isEmpty {
                                        sidebarEpisode = linkTitle
                                        return
                                    }
                                }
                            }
                        }
                    }
                    for child in getAXChildren(el) {
                        if !sidebarEpisode.isEmpty || stopEpWalk { break }
                        findFocusedEpisode(child, depth: depth + 1)
                    }
                }
                findFocusedEpisode(webArea, depth: 0)
            }
        }

        let episodePrefixRegex = "^(?:第\\s*\\d+\\s*[集期话回章部]|EP\\s*\\d+|E\\s*\\d+|S\\d+E\\d+|加更版|抢鲜版|抢先版|沉浸版|纯享版|会员(?:尊享)?版|SVIP版|VIP版|超前点播|先导[片篇]|花絮|特辑|彩蛋|番外|预告|幕后)"
        if !topBarTitle.isEmpty {
            if !sidebarDrama.isEmpty {
                if topBarTitle.contains(sidebarDrama) {
                    return (episodeTitle: topBarTitle, dramaName: sidebarDrama)
                }
                if topBarTitle.range(of: episodePrefixRegex, options: [.regularExpression, .caseInsensitive]) != nil {
                    return (episodeTitle: "\(sidebarDrama) \(topBarTitle)", dramaName: sidebarDrama)
                }
            }
            return (episodeTitle: topBarTitle, dramaName: "")
        }

        if !sidebarDrama.isEmpty {
            if !sidebarEpisode.isEmpty && !sidebarEpisode.contains(sidebarDrama) {
                return (episodeTitle: "\(sidebarDrama) \(sidebarEpisode)", dramaName: sidebarDrama)
            }
            return (episodeTitle: sidebarEpisode.isEmpty ? sidebarDrama : sidebarEpisode, dramaName: sidebarDrama)
        }
        if !sidebarEpisode.isEmpty {
            return (episodeTitle: sidebarEpisode, dramaName: "")
        }
        return nil
    }

    if let tw = targetWid {
        for win in wins {
            var wid: CGWindowID = 0
            if _AXUIElementGetWindow(win, &wid) == .success && wid == tw {
                if let meta = extractMGTVWindowMeta(win) {
                    return meta
                }
                if getAXStringAttr(win, kAXTitleAttribute) != "小窗" {
                    return nil
                }
                break
            }
        }
    }

    let orderedWins = wins.sorted { a, b in
        let ta = getAXStringAttr(a, kAXTitleAttribute).lowercased()
        let tb = getAXStringAttr(b, kAXTitleAttribute).lowercased()
        if (ta == "window") != (tb == "window") {
            return ta == "window"
        }
        return false
    }
    for win in orderedWins {
        if let meta = extractMGTVWindowMeta(win) {
            return meta
        }
    }
    return nil
}

struct TencentVideoPlayerMeta {
    let episodeTitle: String
    let dramaName: String
    let contentModeHint: String
}

func isTencentVideoLobbyWindow(pid: pid_t, targetWid: CGWindowID) -> Bool {
    let appElement = AXUIElementCreateApplication(pid)
    var winRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &winRef) == .success,
          let wins = winRef as? [AXUIElement] else {
        return false
    }
    for win in wins {
        var wid: CGWindowID = 0
        guard _AXUIElementGetWindow(win, &wid) == .success && wid == targetWid else { continue }
        var isLobby = false
        func scan(_ el: AXUIElement, depth: Int) {
            if isLobby || depth > 2 { return }
            if depth > 0 {
                let role = getAXStringAttr(el, kAXRoleAttribute)
                let subrole = getAXStringAttr(el, kAXSubroleAttribute)
                let desc = getAXStringAttr(el, kAXDescriptionAttribute)
                if subrole == "AXSearchField" || desc == "SearchField" || desc == "logo TencentVideo" || desc == "RefreshLabel" {
                    isLobby = true
                    return
                }
                if role == "AXTextField" && desc.lowercased().contains("search") {
                    isLobby = true
                    return
                }
            }
            if depth < 2 {
                for child in getAXChildren(el) {
                    if isLobby { break }
                    scan(child, depth: depth + 1)
                }
            }
        }
        scan(win, depth: 0)
        return isLobby
    }
    return false
}

func tencentContentModeHint(forVideoType videoType: Int) -> String {
    if videoType == 10 { return "variety" }
    if videoType == 1 || videoType == 2 || videoType == 3 { return "drama" }
    return ""
}

func formatTencentVideoMeta(coverTitle rawCover: String, videoTitle rawVideo: String, videoType: Int) -> TencentVideoPlayerMeta? {
    let cover = normalizeAXDisplayText(rawCover)
    var video = normalizeAXDisplayText(rawVideo)
    if cover.isEmpty && video.isEmpty { return nil }

    if !video.isEmpty && video.range(of: "^\\d{1,4}$", options: .regularExpression) != nil {
        video = "第\(video)集"
    }

    let episodeTitle: String
    if !cover.isEmpty && !video.isEmpty {
        if video == cover || video.contains(cover) {
            episodeTitle = video
        } else {
            episodeTitle = "\(cover) \(video)"
        }
    } else if !cover.isEmpty {
        episodeTitle = cover
    } else {
        episodeTitle = video
    }

    return TencentVideoPlayerMeta(
        episodeTitle: episodeTitle,
        dramaName: cover,
        contentModeHint: tencentContentModeHint(forVideoType: videoType)
    )
}

func isValidTencentId(_ raw: String) -> Bool {
    let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.isEmpty || s == "undefined" || s == "(null)" || s == "null" { return false }
    return s.range(of: "^[A-Za-z0-9_]+$", options: .regularExpression) != nil
}

struct TencentHistoryRecord {
    let cid: String
    let vid: String
    let coverTitle: String
    let videoTitle: String
    let videoType: Int
    let viewDate: Int64
}

func parseTencentHistoryPlist(at path: String) -> (
    byCid: [String: TencentHistoryRecord],
    byVid: [String: TencentHistoryRecord],
    latest: TencentHistoryRecord?
) {
    var byCid: [String: TencentHistoryRecord] = [:]
    var byVid: [String: TencentHistoryRecord] = [:]
    var latest: TencentHistoryRecord? = nil

    guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
          let plist = (try? PropertyListSerialization.propertyList(from: data, options: [], format: nil)) as? [String: Any],
          let objects = plist["$objects"] as? [Any],
          let top = plist["$top"] as? [String: Any] else {
        return (byCid, byVid, latest)
    }

    func uidIndex(_ val: Any?) -> Int? {
        guard let v = val else { return nil }
        if v is String || v is NSString || v is NSNumber || v is [Any] || v is [String: Any] || v is Data {
            return nil
        }
        let desc = String(describing: v)
        guard let r = desc.range(of: "value = "),
              let end = desc[r.upperBound...].firstIndex(of: "}") else {
            return nil
        }
        return Int(desc[r.upperBound..<end])
    }

    func resolve(_ val: Any?, depth: Int = 0) -> Any? {
        if depth > 12 { return nil }
        if let idx = uidIndex(val), idx >= 0 && idx < objects.count {
            return resolve(objects[idx], depth: depth + 1)
        }
        if let s = val as? String, s == "$null" { return nil }
        return val
    }

    func resolveDict(_ val: Any?) -> [String: Any]? {
        guard let raw = resolve(val) as? [String: Any] else { return nil }
        if let keys = raw["NS.keys"] as? [Any], let vals = raw["NS.objects"] as? [Any] {
            var out: [String: Any] = [:]
            for (k, v) in zip(keys, vals) {
                if let ks = resolve(k) as? String {
                    out[ks] = v
                }
            }
            return out
        }
        return raw
    }

    func resolveArray(_ val: Any?) -> [Any] {
        guard let raw = resolve(val) as? [String: Any], let arr = raw["NS.objects"] as? [Any] else {
            return (resolve(val) as? [Any]) ?? []
        }
        return arr
    }

    guard let root = resolveDict(top["root"]) else {
        return (byCid, byVid, latest)
    }

    for listKey in ["stashesPB", "historyPB", "unLoginHistoryPB"] {
        for item in resolveArray(root[listKey]) {
            guard let rec = resolveDict(item) else { continue }
            let cid = (resolve(rec["cid"]) as? String) ?? ""
            let vid = (resolve(rec["vid"]) as? String) ?? ""
            let cover = normalizeAXDisplayText((resolve(rec["coverTitle"]) as? String) ?? "")
            let vtitle = normalizeAXDisplayText((resolve(rec["videoTitle"]) as? String) ?? "")
            let viewDate = (resolve(rec["viewDate"]) as? NSNumber)?.int64Value ?? 0
            let videoType = (resolve(rec["videoType"]) as? NSNumber)?.intValue ?? 0
            if cover.isEmpty && vtitle.isEmpty { continue }

            let record = TencentHistoryRecord(
                cid: cid,
                vid: vid,
                coverTitle: cover,
                videoTitle: vtitle,
                videoType: videoType,
                viewDate: viewDate
            )
            if isValidTencentId(cid) {
                if let prev = byCid[cid] {
                    if record.viewDate >= prev.viewDate { byCid[cid] = record }
                } else {
                    byCid[cid] = record
                }
            }
            if isValidTencentId(vid) {
                if let prev = byVid[vid] {
                    if record.viewDate >= prev.viewDate { byVid[vid] = record }
                } else {
                    byVid[vid] = record
                }
            }
            if latest == nil || record.viewDate > latest!.viewDate {
                latest = record
            }
        }
    }

    return (byCid, byVid, latest)
}

func extractRegexGroups(_ pattern: String, in text: String) -> [String]? {
    guard let re = try? NSRegularExpression(pattern: pattern, options: []) else { return nil }
    let ns = text as NSString
    guard let m = re.firstMatch(in: text, options: [], range: NSRange(location: 0, length: ns.length)) else {
        return nil
    }
    var groups: [String] = []
    for i in 1..<m.numberOfRanges {
        let r = m.range(at: i)
        groups.append(r.location != NSNotFound ? ns.substring(with: r) : "")
    }
    return groups
}

func getTencentVideoPlayerMeta(pid: pid_t, targetWid: CGWindowID? = nil) -> TencentVideoPlayerMeta? {
    if let tw = targetWid, isTencentVideoLobbyWindow(pid: pid, targetWid: tw) {
        return nil
    }

    let fm = FileManager.default
    let containerLib = NSString(string: "~/Library/Containers/com.tencent.tenvideo/Data/Library").expandingTildeInPath
    guard fm.fileExists(atPath: containerLib) else { return nil }

    let logsDir = (containerLib as NSString).appendingPathComponent("Logs")
    let historyPath = (containerLib as NSString).appendingPathComponent("Application Support/history/userV2.plist")

    var evoFiles: [(path: String, mtime: TimeInterval, size: UInt64)] = []
    if let entries = try? fm.contentsOfDirectory(atPath: logsDir) {
        for name in entries where name.hasPrefix("EVO ") && name.hasSuffix(".log") {
            let fullPath = (logsDir as NSString).appendingPathComponent(name)
            if let attrs = try? fm.attributesOfItem(atPath: fullPath),
               let mod = attrs[.modificationDate] as? Date,
               let sz = attrs[.size] as? NSNumber {
                evoFiles.append((fullPath, mod.timeIntervalSince1970, sz.uint64Value))
            }
        }
        evoFiles.sort { $0.mtime > $1.mtime }
    }
    let recentEvo = Array(evoFiles.prefix(3))

    var histMtime: TimeInterval = 0
    if let attrs = try? fm.attributesOfItem(atPath: historyPath),
       let mod = attrs[.modificationDate] as? Date {
        histMtime = mod.timeIntervalSince1970
    }
    if recentEvo.isEmpty && histMtime == 0 { return nil }

    let newestEvoPath = recentEvo.first?.path ?? "none"
    let newestKey = recentEvo.first.map { "\($0.path)|\($0.size)|\(Int64($0.mtime * 1000))" } ?? "none"
    let histMtimeMs = Int64(histMtime * 1000)
    let cacheKey = "\(newestKey)|\(histMtimeMs)"
    let cachePath = (NSTemporaryDirectory() as NSString).appendingPathComponent("cowatch_tencent_meta_cache.json")
    let nowEpoch = Date().timeIntervalSince1970

    if let cachedData = try? Data(contentsOf: URL(fileURLWithPath: cachePath)),
       let obj = (try? JSONSerialization.jsonObject(with: cachedData)) as? [String: Any] {
        let ep = (obj["episode_title"] as? String) ?? ""
        let dr = (obj["drama_name"] as? String) ?? ""
        let mode = (obj["content_mode_hint"] as? String) ?? ""
        let exactHit = (obj["cache_key"] as? String) == cacheKey
        let cachedEvoPath = (obj["evo_path"] as? String) ?? ""
        let cachedHistMs = (obj["hist_mtime_ms"] as? NSNumber)?.int64Value ?? -1
        let cachedAt = (obj["cached_at"] as? NSNumber)?.doubleValue ?? 0
        // 腾讯视频播放期间每秒都在往 EVO 日志里刷心跳，导致 size/mtime 频繁变化；
        // 只要同一份日志且 userV2.plist 历史记录未变化，12 秒内直接复用缓存，避免每帧重扫 MB 级日志
        let ttlHit = (!ep.isEmpty || !dr.isEmpty)
            && cachedEvoPath == newestEvoPath
            && cachedHistMs == histMtimeMs
            && (nowEpoch - cachedAt) >= 0
            && (nowEpoch - cachedAt) < 12.0
        if exactHit || ttlHit {
            return (ep.isEmpty && dr.isEmpty) ? nil : TencentVideoPlayerMeta(episodeTitle: ep, dramaName: dr, contentModeHint: mode)
        }
    }

    let reTabEq = try? NSRegularExpression(
        pattern: #"\[505\]\[Top\] (?:new tab|updateCurTab entry tab) cid = ([A-Za-z0-9_]+),\s*vid = ([A-Za-z0-9_]+)"#
    )
    let reTabColon = try? NSRegularExpression(
        pattern: #"\[505\]\[Top\] updateCurTab (?:add|exist) tab:\s*vid:\s*([A-Za-z0-9_]+)\s+cid:\s*([A-Za-z0-9_]+)"#
    )
    let reSetPage = try? NSRegularExpression(
        pattern: #"setPageInfo page,\s*pageCid = ([A-Za-z0-9_]+),\s*pageVid = ([A-Za-z0-9_]+)"#
    )
    let reCoverId = try? NSRegularExpression(pattern: #"^\s*coverId:\s*'([^']+)'"#)
    let reTitleProp = try? NSRegularExpression(pattern: #"^\s*title:\s*'([^']+)'"#)
    let reTypeProp = try? NSRegularExpression(pattern: #"^\s*type:\s*(\d+)"#)
    let reAuthVideo = try? NSRegularExpression(
        pattern: #"(?:Processing auth data|Content %s) for video: %s \(%s\) "(.+)" "([A-Za-z0-9_]+)""#
    )
    let reTimestampPrefix = try? NSRegularExpression(pattern: #"^\d{4}-\d{2}-\d{2} "#)

    func matchGroups(_ re: NSRegularExpression?, _ line: String) -> [String]? {
        guard let re = re else { return nil }
        let ns = line as NSString
        guard let m = re.firstMatch(in: line, options: [], range: NSRange(location: 0, length: ns.length)) else {
            return nil
        }
        var out: [String] = []
        for idx in 1..<m.numberOfRanges {
            let r = m.range(at: idx)
            out.append(r.location != NSNotFound ? ns.substring(with: r) : "")
        }
        return out
    }

    var activeCid = ""
    var activeVid = ""
    var cidToCover: [String: (title: String, videoType: Int)] = [:]
    var vidToTitle: [String: String] = [:]

    // 从较旧到较新遍历最近 3 个 EVO 日志，确保后面的事件覆盖前面，且跨 5MB 日志轮转也能拿到封面元数据
    for evo in recentEvo.reversed() {
        guard let content = try? String(contentsOfFile: evo.path, encoding: .utf8) else { continue }
        let lines = content.components(separatedBy: .newlines)
        for (i, line) in lines.enumerated() {
            if line.contains("[505][Top]") {
                if let g = matchGroups(reTabEq, line), g.count == 2 {
                    if isValidTencentId(g[0]) { activeCid = g[0] }
                    if isValidTencentId(g[1]) { activeVid = g[1] }
                } else if let g = matchGroups(reTabColon, line), g.count == 2 {
                    if isValidTencentId(g[1]) { activeCid = g[1] }
                    if isValidTencentId(g[0]) { activeVid = g[0] }
                }
            } else if line.contains("setPageInfo page") {
                if let g = matchGroups(reSetPage, line), g.count == 2 {
                    if isValidTencentId(g[0]) { activeCid = g[0] }
                    if isValidTencentId(g[1]) { activeVid = g[1] }
                }
            } else if line.contains("\"play_scene\":\"main_player\"") {
                if let braceIdx = line.firstIndex(of: "{"),
                   let jsonData = String(line[braceIdx...]).data(using: .utf8),
                   let dict = (try? JSONSerialization.jsonObject(with: jsonData)) as? [String: Any] {
                    let candsCid = [dict["fml_cid"] as? String, dict["cid"] as? String]
                    if let c = candsCid.compactMap({ $0 }).first(where: { isValidTencentId($0) }) {
                        activeCid = c
                    }
                    let candsVid = [dict["fml_vid"] as? String, dict["play_vid"] as? String, dict["vid"] as? String]
                    if let v = candsVid.compactMap({ $0 }).first(where: { isValidTencentId($0) }) {
                        activeVid = v
                    }
                }
            } else if line.contains("coverId:") {
                if let g = matchGroups(reCoverId, line), let cid = g.first, isValidTencentId(cid) {
                    var foundTitle = ""
                    var foundType = 0
                    let startIdx = max(0, i - 35)
                    var j = i - 1
                    while j >= startIdx {
                        let prev = lines[j]
                        if matchGroups(reTimestampPrefix, prev) != nil { break }
                        if foundTitle.isEmpty, let tg = matchGroups(reTitleProp, prev), let t = tg.first, !t.isEmpty {
                            foundTitle = t
                        }
                        if foundType == 0, let tyg = matchGroups(reTypeProp, prev), let ts = tyg.first, let ti = Int(ts) {
                            foundType = ti
                        }
                        if !foundTitle.isEmpty && foundType != 0 { break }
                        j -= 1
                    }
                    if !foundTitle.isEmpty {
                        cidToCover[cid] = (foundTitle, foundType)
                    }
                }
            } else if line.contains("for video: %s (%s)") {
                if let g = matchGroups(reAuthVideo, line), g.count == 2, isValidTencentId(g[1]), !g[0].isEmpty {
                    vidToTitle[g[1]] = g[0]
                }
            }
        }
    }

    var resolvedCover = ""
    var resolvedVideo = ""
    var resolvedType = 0

    if !activeCid.isEmpty, let cov = cidToCover[activeCid] {
        resolvedCover = cov.title
        resolvedType = cov.videoType
    }
    if !activeVid.isEmpty, let vt = vidToTitle[activeVid] {
        resolvedVideo = vt
    }

    // 若日志轮转导致缺少标题或日志无活跃主播放器记录，用本地 userV2.plist 补全/兜底
    if (resolvedCover.isEmpty || resolvedVideo.isEmpty || (activeCid.isEmpty && activeVid.isEmpty)) && histMtime > 0 {
        let hist = parseTencentHistoryPlist(at: historyPath)
        if !activeCid.isEmpty || !activeVid.isEmpty {
            if let byV = hist.byVid[activeVid] {
                if resolvedCover.isEmpty { resolvedCover = byV.coverTitle }
                if resolvedVideo.isEmpty { resolvedVideo = byV.videoTitle }
                if resolvedType == 0 { resolvedType = byV.videoType }
            }
            if let byC = hist.byCid[activeCid] {
                if resolvedCover.isEmpty { resolvedCover = byC.coverTitle }
                if resolvedVideo.isEmpty && (activeVid.isEmpty || byC.vid == activeVid) {
                    resolvedVideo = byC.videoTitle
                }
                if resolvedType == 0 { resolvedType = byC.videoType }
            }
        } else if let latest = hist.latest {
            let nowSec = Int64(Date().timeIntervalSince1970)
            if latest.viewDate > 0 && abs(nowSec - latest.viewDate) <= 86400 {
                resolvedCover = latest.coverTitle
                resolvedVideo = latest.videoTitle
                resolvedType = latest.videoType
            }
        }
    }

    let meta = formatTencentVideoMeta(coverTitle: resolvedCover, videoTitle: resolvedVideo, videoType: resolvedType)
    let cachePayload: [String: Any] = [
        "cache_key": cacheKey,
        "evo_path": newestEvoPath,
        "hist_mtime_ms": histMtimeMs,
        "cached_at": nowEpoch,
        "episode_title": meta?.episodeTitle ?? "",
        "drama_name": meta?.dramaName ?? "",
        "content_mode_hint": meta?.contentModeHint ?? ""
    ]
    if let data = try? JSONSerialization.data(withJSONObject: cachePayload) {
        try? data.write(to: URL(fileURLWithPath: cachePath), options: .atomic)
    }
    return meta
}

// MARK: - 常驻 ScreenCaptureKit 流式取帧 + 字幕带高速轻检 (--daemon)

func computeSubtitleBandCells(from bandImg: CGImage) -> [Float]? {
    let gw = 64
    let gh = 16
    let gcs = CGColorSpaceCreateDeviceGray()
    guard let ctx = CGContext(
        data: nil,
        width: gw,
        height: gh,
        bitsPerComponent: 8,
        bytesPerRow: gw,
        space: gcs,
        bitmapInfo: 0
    ) else {
        return nil
    }
    ctx.interpolationQuality = .low
    ctx.draw(bandImg, in: CGRect(x: 0, y: 0, width: gw, height: gh))
    guard let raw = ctx.data else { return nil }
    let ptr = raw.bindMemory(to: UInt8.self, capacity: gw * gh)
    // 划分为 16x4 = 64 个 4x4 单元格，捕捉短台词（3~4字）出现的局部亮度跳变
    var cells = [Float](repeating: 0, count: 64)
    for cy in 0..<4 {
        for cx in 0..<16 {
            var sum: Int = 0
            for dy in 0..<4 {
                let rowOff = (cy * 4 + dy) * gw + cx * 4
                sum += Int(ptr[rowOff]) + Int(ptr[rowOff + 1]) + Int(ptr[rowOff + 2]) + Int(ptr[rowOff + 3])
            }
            cells[cy * 16 + cx] = Float(sum) / 16.0
        }
    }
    return cells
}

func maxSubtitleBandCellDiff(_ a: [Float], _ b: [Float]) -> Float {
    guard a.count == b.count else { return 255.0 }
    var maxD: Float = 0
    for i in 0..<a.count {
        let d = abs(a[i] - b[i])
        if d > maxD { maxD = d }
    }
    return maxD
}

enum VisualDiffResult: Equatable {
    case same
    case different
    case incomparable
}

func compareImagesVisually(_ a: CGImage, _ b: CGImage) -> VisualDiffResult {
    let gw = 32
    let gh = 18
    let gcs = CGColorSpaceCreateDeviceGray()
    func sampleLuma(_ img: CGImage, cropRect: CGRect? = nil) -> [UInt8]? {
        let target: CGImage
        if let rect = cropRect {
            guard let cropped = img.cropping(to: rect) else { return nil }
            target = cropped
        } else {
            target = img
        }
        guard let ctx = CGContext(
            data: nil,
            width: gw,
            height: gh,
            bitsPerComponent: 8,
            bytesPerRow: gw,
            space: gcs,
            bitmapInfo: 0
        ) else {
            return nil
        }
        // 高质量缩采样避免将 3K 帧缩至 32x18 时因最近邻混叠在锐利边沿误报差异（如 +54px 裁切边界）
        ctx.interpolationQuality = .high
        ctx.draw(target, in: CGRect(x: 0, y: 0, width: gw, height: gh))
        guard let raw = ctx.data else { return nil }
        let ptr = raw.bindMemory(to: UInt8.self, capacity: gw * gh)
        return Array(UnsafeBufferPointer(start: ptr, count: gw * gh))
    }
    func diffMetrics(_ la: [UInt8], _ lb: [UInt8]) -> (mean: Double, strong: Int) {
        var sumDiff = 0
        var strongDiffPixels = 0
        for i in 0..<la.count {
            let d = abs(Int(la[i]) - Int(lb[i]))
            sumDiff += d
            if d >= 20 {
                strongDiffPixels += 1
            }
        }
        return (Double(sumDiff) / Double(la.count), strongDiffPixels)
    }

    let aw = Double(max(1, a.width))
    let ah = Double(max(1, a.height))
    let bw = Double(max(1, b.width))
    let bh = Double(max(1, b.height))
    let arA = aw / ah
    let arB = bw / bh
    let arRatio = max(arA, arB) / min(arA, arB)

    // 窗口刚发生大幅缩放（宽高比变化 > 8%）时，两帧几何结构不可比；返回 incomparable 交由调用方保留新帧且不立即判死流
    if arRatio > 1.08 {
        return .incomparable
    }

    if arRatio <= 1.01 {
        guard let la = sampleLuma(a), let lb = sampleLuma(b), la.count == lb.count else {
            return .different
        }
        let m = diffMetrics(la, lb)
        return (m.mean >= 3.0 || m.strong >= 6) ? .different : .same
    }

    // 小幅宽高比差异（例如 SCStream 与 screencapture 之间相差共享边栏/标题栏高度）：
    // 将相对更“高”的一帧按 顶/中/底 等比裁切到另一帧的宽高比后取最小差异，避免静态暂停帧竖向错位误报卡死
    let tallerImg = arA < arB ? a : b
    let shorterImg = arA < arB ? b : a
    let targetAr = Double(max(1, shorterImg.width)) / Double(max(1, shorterImg.height))
    guard let shorterLuma = sampleLuma(shorterImg) else { return .different }

    let tw = Double(tallerImg.width)
    let th = Double(tallerImg.height)
    let cropH = max(1.0, min(th, (tw / targetAr).rounded()))
    let extra = max(0.0, th - cropH)
    let candidateRects = [
        CGRect(x: 0, y: 0, width: tw, height: cropH),
        CGRect(x: 0, y: (extra * 0.5).rounded(), width: tw, height: cropH),
        CGRect(x: 0, y: extra, width: tw, height: cropH)
    ]

    for rect in candidateRects {
        if let croppedLuma = sampleLuma(tallerImg, cropRect: rect), croppedLuma.count == shorterLuma.count {
            let m = diffMetrics(croppedLuma, shorterLuma)
            // 裁切边界可能残留 1-2px 重采样误差，阈值略宽于同比例比对，但远小于真实画面切换差异
            if m.mean < 4.5 && m.strong < 12 {
                return .same
            }
        }
    }
    return .different
}

func sckCooldownSeconds(forCount count: Int) -> TimeInterval {
    switch count {
    case ...1: return 15.0
    case 2: return 30.0
    case 3: return 60.0
    default: return 120.0
    }
}

// 累计窗口必须显著大于最大冷却时长（120s）加探测延迟，否则冷却刚结束计数就会被清回 1 导致退避循环回 15s
let sckStallResetWindowSec: TimeInterval = 300.0

func nextSckStallCount(
    prev: (count: Int, lastAt: TimeInterval)?,
    now: TimeInterval,
    resetWindow: TimeInterval = sckStallResetWindowSec
) -> Int {
    guard let prev = prev, (now - prev.lastAt) < resetWindow else {
        return 1
    }
    return prev.count + 1
}

func normalizeSubtitleForFastDiff(_ text: String, isVariety: Bool) -> String {
    var s = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if isVariety, let colonRange = s.range(of: "^[^：:\\s]{1,12}[：:]\\s*", options: .regularExpression) {
        s = String(s[colonRange.upperBound...])
    }
    let stripped = s.replacingOccurrences(
        of: "[\\s：:，,。.！!？?、\"“”'‘’·•·▪◆▶►▷\\-_~|/\\\\]+",
        with: "",
        options: .regularExpression
    )
    return stripped
}

func fastSubtitleLooksChanged(_ curJoined: String, lastSubtitle: String, isVariety: Bool) -> Bool {
    let cur = normalizeSubtitleForFastDiff(curJoined, isVariety: isVariety)
    if cur.isEmpty { return false }
    let prev = normalizeSubtitleForFastDiff(lastSubtitle, isVariety: isVariety)
    if prev.isEmpty { return true }
    if cur == prev { return false }
    let minLen = min(cur.count, prev.count)
    let maxLen = max(cur.count, prev.count)
    if minLen >= 4 && (cur.contains(prev) || prev.contains(cur)) && Double(minLen) / Double(maxLen) >= 0.72 {
        return false
    }
    return true
}

func runFastSubtitleCheck(
    on cgImage: CGImage,
    effectiveMode: String,
    subtitleLang: String = "auto",
    prevCells: inout [Float]?
) -> (skipped: Bool, subtitles: [String], isPaused: Bool) {
    let imgW = Double(cgImage.width)
    let imgH = Double(cgImage.height)
    guard imgW >= 100 && imgH >= 80 else {
        return (false, [], false)
    }

    let isVariety = (effectiveMode == "variety")
    let (videoBottomY, videoTopY) = detectActiveVideoVerticalBounds(in: cgImage)
    let videoH = max(0.28, videoTopY - videoBottomY)
    let baseSubMaxY: Double = isVariety ? 0.21 : 0.28
    let subtitleMaxY: Double = max(baseSubMaxY, videoBottomY + baseSubMaxY * videoH)
    let cropX = isVariety ? 0.14 : 0.12
    let cropW = isVariety ? 0.74 : 0.76
    let cropYBottom = 0.005
    let baseCropH = isVariety ? 0.265 : 0.275
    let cropH = min(0.85, max(baseCropH, subtitleMaxY + 0.06 - cropYBottom))
    let cgCropRect = CGRect(
        x: imgW * cropX,
        y: imgH * (1.0 - cropYBottom - cropH),
        width: imgW * cropW,
        height: imgH * cropH
    )
    guard let bandImg = cgImage.cropping(to: cgCropRect) else {
        return (false, [], false)
    }

    if let curCells = computeSubtitleBandCells(from: bandImg) {
        if let old = prevCells, maxSubtitleBandCellDiff(curCells, old) < 2.2 {
            return (true, [], false)
        }
        prevCells = curCells
    }

    let textReq = VNRecognizeTextRequest()
    textReq.recognitionLevel = .accurate
    textReq.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US", "ko-KR", "ja-JP"]
    textReq.usesLanguageCorrection = true
    if #available(macOS 13.0, *) {
        textReq.automaticallyDetectsLanguage = true
    }
    try? VNImageRequestHandler(cgImage: bandImg, options: [:]).perform([textReq])

    let varietyBadgeMinY = videoBottomY + 0.025 * videoH
    let varietyBadgeMaxY = max(0.19, videoBottomY + 0.19 * videoH)
    let varietyBadgeTopY = max(0.27, videoBottomY + 0.27 * videoH)
    let varietyFlowerMaxY = max(0.24, videoBottomY + 0.24 * videoH)
    var isPaused = false
    var bottomProgressMaxY = 0.0
    var rawFastObs: [(text: String, x: Double, y: Double, w: Double, h: Double, midX: Double, maxY: Double, conf: Double)] = []
    let bandW = Double(bandImg.width)
    let bandH = Double(bandImg.height)

    for obs in (textReq.results ?? []) {
        guard let cand = obs.topCandidates(1).first else { continue }
        let text = cand.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { continue }
        if sharedPauseKeywords.contains(where: { text.contains($0) }) {
            isPaused = true
            continue
        }
        if !isVariety && isTiltedSubtitleObservation(obs, imageWidth: bandW, imageHeight: bandH) {
            continue
        }
        let b = obs.boundingBox
        let x = cropX + Double(b.origin.x) * cropW
        let y = cropYBottom + Double(b.origin.y) * cropH
        let w = Double(b.size.width) * cropW
        let h = Double(b.size.height) * cropH
        let midX = x + w / 2.0
        let maxY = y + h
        let tRange = NSRange(text.startIndex..<text.endIndex, in: text)
        if sharedProgressRegex?.firstMatch(in: text, range: tRange) != nil {
            if y < 0.28 && x < 0.55 {
                bottomProgressMaxY = max(bottomProgressMaxY, maxY)
            }
            continue
        }
        if text.range(of: "^[-+]?\\d{1,2}[:：]\\d{2}(?:[:：]\\d{2})?$", options: .regularExpression) != nil { continue }
        if text.range(of: "^\\d+(?:\\.\\d+)?[xX]$", options: .regularExpression) != nil { continue }
        if isSharedSubtitleNoise(text) || (isVariety && isSharedVarietyBannerOrnament(text)) {
            continue
        }
        rawFastObs.append((text: text, x: x, y: y, w: w, h: h, midX: midX, maxY: maxY, conf: Double(cand.confidence)))
    }

    typealias FastSubItem = (text: String, x: Double, y: Double, w: Double, h: Double, conf: Double)
    var items: [FastSubItem] = []
    for ob in rawFastObs {
        let isSpeakerBadge = isVariety
            && ob.y >= varietyBadgeMinY && ob.y <= varietyBadgeMaxY && ob.maxY <= varietyBadgeTopY
            && ob.x >= 0.16 && ob.x <= 0.40 && ob.w <= 0.20 && ob.h <= 0.135
            && ob.midX >= 0.20 && ob.midX <= 0.46
        let isLeftCornerAd = isVariety
            ? (!isSpeakerBadge && (ob.midX < 0.25 || (ob.x < 0.23 && ob.w < 0.18)))
            : (ob.midX < 0.18 || (ob.x < 0.16 && ob.w < 0.14))
        let isVarietyFlowerBox = isVariety && !isSpeakerBadge && (ob.maxY > varietyFlowerMaxY || ob.h > 0.085)
        let isBottomBarControl = (bottomProgressMaxY > 0.0 && ob.y < bottomProgressMaxY + 0.005 && ob.h <= 0.05 && ob.w <= 0.35)
            || (videoBottomY >= 0.06 && (ob.y + ob.h * 0.5) < videoBottomY && ob.h <= 0.045 && ob.w <= 0.18)
        let isOversizedPropBox = !isVariety && (ob.h > 0.135 || ob.maxY > subtitleMaxY + 0.08)

        if ob.x > 0.68 || ob.midX > 0.72 || isLeftCornerAd || isVarietyFlowerBox || isBottomBarControl || isOversizedPropBox { continue }
        if !((ob.y >= 0.008 || ob.maxY >= 0.045) && ob.y <= subtitleMaxY && ob.midX >= 0.20 && ob.midX <= 0.88) { continue }
        if ob.text.range(of: "\\p{Han}", options: .regularExpression) == nil && ob.conf < 0.50 { continue }

        items.append((text: ob.text, x: ob.x, y: ob.y, w: ob.w, h: ob.h, conf: ob.conf))
    }

    func sameFastLine(_ a: FastSubItem, _ b: FastSubItem) -> Bool {
        let overlap = min(a.y + a.h, b.y + b.h) - max(a.y, b.y)
        let minH = max(0.001, min(a.h, b.h))
        if overlap >= 0.35 * minH {
            return true
        }
        let midA = a.y + a.h / 2.0
        let midB = b.y + b.h / 2.0
        return abs(midA - midB) <= min(0.035, max(a.h, b.h) * 0.65)
    }

    if !isVariety && !items.isEmpty {
        items = filterDramaSubtitleItems(
            items,
            videoBottomY: videoBottomY,
            videoH: videoH,
            extract: { $0 },
            sameLine: sameFastLine
        )
    }

    items.sort { a, b in
        if sameFastLine(a, b) {
            return a.x < b.x
        }
        return (a.y + a.h / 2.0) > (b.y + b.h / 2.0)
    }

    var groupedLines: [[FastSubItem]] = []
    for item in items {
        if let lastLine = groupedLines.last, lastLine.contains(where: { sameFastLine($0, item) }) {
            groupedLines[groupedLines.count - 1].append(item)
        } else {
            groupedLines.append([item])
        }
    }
    let lineTexts = groupedLines.map { line in
        line.sorted { $0.x < $1.x }.map { $0.text }.joined(separator: " ")
    }
    let filteredSubs = filterSubtitlesByLang(lineTexts, subtitleLang: subtitleLang).filtered
    return (false, filteredSubs, isPaused)
}

// MARK: - 60 秒内存音频环形缓存（供伴看回溯剧声，不落盘，伴看停止即清）

final class AudioRingBuffer {
    private struct Chunk {
        let timestamp: TimeInterval
        let durationSec: Double
        let samples: [Int16]
        let peak: Float
    }

    private let lock = NSLock()
    private let maxWindowSec: Double
    private var chunks: [Chunk] = []
    private var sampleRate: Double = 48_000.0
    private var channelCount: Int = 2

    init(maxWindowSec: Double = 62.0) {
        self.maxWindowSec = max(10.0, maxWindowSec)
    }

    func clear() {
        lock.lock()
        chunks.removeAll(keepingCapacity: false)
        lock.unlock()
    }

    func status() -> [String: Any] {
        lock.lock()
        let bufferedSec = computeBufferedSecLocked()
        let hasAudio = chunks.contains(where: { $0.peak > 0.0005 })
        let sr = sampleRate
        let ch = channelCount
        let count = chunks.count
        lock.unlock()
        return [
            "buffered_sec": round(bufferedSec * 10.0) / 10.0,
            "has_audio": hasAudio,
            "sample_rate": sr,
            "channels": ch,
            "chunks": count,
        ]
    }

    private func computeBufferedSecLocked() -> Double {
        guard let first = chunks.first, let last = chunks.last else { return 0.0 }
        let span = max(0.0, (last.timestamp + last.durationSec) - first.timestamp)
        return min(60.0, span)
    }

    func append(sampleBuffer: CMSampleBuffer) {
        guard CMSampleBufferIsValid(sampleBuffer),
              CMSampleBufferDataIsReady(sampleBuffer),
              let fmtDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(fmtDesc) else {
            return
        }
        let asbd = asbdPtr.pointee
        guard asbd.mFormatID == kAudioFormatLinearPCM,
              asbd.mSampleRate > 0,
              asbd.mChannelsPerFrame > 0 else {
            return
        }

        let numFrames = Int(CMSampleBufferGetNumSamples(sampleBuffer))
        guard numFrames > 0 else { return }

        let channels = min(2, max(1, Int(asbd.mChannelsPerFrame)))
        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        let isNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
        let bitsPerChannel = Int(asbd.mBitsPerChannel)

        var bufferListSizeNeeded: Int = 0
        let sizeStatus = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: &bufferListSizeNeeded,
            bufferListOut: nil,
            bufferListSize: 0,
            blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil,
            flags: 0,
            blockBufferOut: nil
        )
        guard sizeStatus == noErr, bufferListSizeNeeded > 0 else { return }

        let rawPtr = UnsafeMutableRawPointer.allocate(
            byteCount: bufferListSizeNeeded,
            alignment: MemoryLayout<AudioBufferList>.alignment
        )
        defer { rawPtr.deallocate() }
        let ablPtr = rawPtr.bindMemory(to: AudioBufferList.self, capacity: 1)

        var blockBuffer: CMBlockBuffer?
        let getStatus = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: nil,
            bufferListOut: ablPtr,
            bufferListSize: bufferListSizeNeeded,
            blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil,
            flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            blockBufferOut: &blockBuffer
        )
        guard getStatus == noErr else { return }

        let buffers = UnsafeMutableAudioBufferListPointer(ablPtr)
        guard !buffers.isEmpty else { return }

        var interleaved = [Int16](repeating: 0, count: numFrames * channels)
        var peak: Float = 0

        if isFloat && bitsPerChannel == 32 {
            if isNonInterleaved {
                let availCh = min(channels, buffers.count)
                for c in 0..<availCh {
                    guard let mData = buffers[c].mData else { continue }
                    let count = min(numFrames, Int(buffers[c].mDataByteSize) / MemoryLayout<Float>.size)
                    let fPtr = mData.assumingMemoryBound(to: Float.self)
                    for i in 0..<count {
                        let v = max(-1.0, min(1.0, fPtr[i]))
                        let av = abs(v)
                        if av > peak { peak = av }
                        interleaved[i * channels + c] = Int16(max(-32768.0, min(32767.0, round(v * 32767.0))))
                    }
                }
            } else if let mData = buffers[0].mData {
                let srcChannels = max(1, Int(asbd.mChannelsPerFrame))
                let totalFloats = Int(buffers[0].mDataByteSize) / MemoryLayout<Float>.size
                let framesAvail = min(numFrames, totalFloats / srcChannels)
                let fPtr = mData.assumingMemoryBound(to: Float.self)
                for i in 0..<framesAvail {
                    for c in 0..<channels {
                        let v = max(-1.0, min(1.0, fPtr[i * srcChannels + c]))
                        let av = abs(v)
                        if av > peak { peak = av }
                        interleaved[i * channels + c] = Int16(max(-32768.0, min(32767.0, round(v * 32767.0))))
                    }
                }
            }
        } else if !isFloat && bitsPerChannel == 16 {
            if isNonInterleaved {
                let availCh = min(channels, buffers.count)
                for c in 0..<availCh {
                    guard let mData = buffers[c].mData else { continue }
                    let count = min(numFrames, Int(buffers[c].mDataByteSize) / MemoryLayout<Int16>.size)
                    let iPtr = mData.assumingMemoryBound(to: Int16.self)
                    for i in 0..<count {
                        let s = iPtr[i]
                        let av = abs(Float(s)) / 32768.0
                        if av > peak { peak = av }
                        interleaved[i * channels + c] = s
                    }
                }
            } else if let mData = buffers[0].mData {
                let srcChannels = max(1, Int(asbd.mChannelsPerFrame))
                let totalShorts = Int(buffers[0].mDataByteSize) / MemoryLayout<Int16>.size
                let framesAvail = min(numFrames, totalShorts / srcChannels)
                let iPtr = mData.assumingMemoryBound(to: Int16.self)
                for i in 0..<framesAvail {
                    for c in 0..<channels {
                        let s = iPtr[i * srcChannels + c]
                        let av = abs(Float(s)) / 32768.0
                        if av > peak { peak = av }
                        interleaved[i * channels + c] = s
                    }
                }
            }
        } else {
            return
        }

        let nowTs = Date().timeIntervalSince1970
        let durSec = Double(numFrames) / asbd.mSampleRate
        let startTs = nowTs - durSec

        lock.lock()
        if abs(sampleRate - asbd.mSampleRate) > 1.0 || channelCount != channels {
            chunks.removeAll(keepingCapacity: true)
            sampleRate = asbd.mSampleRate
            channelCount = channels
        }
        chunks.append(Chunk(timestamp: startTs, durationSec: durSec, samples: interleaved, peak: peak))
        let cutoff = nowTs - maxWindowSec
        if let firstKeep = chunks.firstIndex(where: { ($0.timestamp + $0.durationSec) >= cutoff }) {
            if firstKeep > 0 {
                chunks.removeFirst(firstKeep)
            }
        } else {
            chunks.removeAll(keepingCapacity: true)
        }
        lock.unlock()
    }

    func extractToM4A(secondsAgo: Double, durationSec: Double, outPath: String) -> [String: Any] {
        let clampedDur = max(5.0, min(30.0, durationSec))
        let clampedAgo = max(0.0, secondsAgo)
        let nowTs = Date().timeIntervalSince1970

        lock.lock()
        let snapshot = chunks
        let sr = sampleRate
        let ch = channelCount
        let bufferedSec = computeBufferedSecLocked()
        lock.unlock()

        if clampedAgo > 65.0 {
            return [
                "ok": false,
                "out_of_range": true,
                "buffered_sec": round(bufferedSec * 10.0) / 10.0,
                "error": "伴看音频缓存仅保留最近 60 秒，请求时刻已超出范围",
            ]
        }

        guard let firstChunk = snapshot.first, let lastChunk = snapshot.last else {
            return [
                "ok": false,
                "buffered_sec": 0.0,
                "error": "当前伴看音频缓存为空（请确认视频正在播放且已授予屏幕录制权限）",
            ]
        }

        let earliestTs = firstChunk.timestamp
        let latestTs = lastChunk.timestamp + lastChunk.durationSec

        var winStart: TimeInterval
        var winEnd: TimeInterval
        if clampedAgo <= 0.5 {
            winEnd = latestTs
            winStart = max(earliestTs, latestTs - clampedDur)
        } else {
            let targetCenter = nowTs - clampedAgo
            if targetCenter < earliestTs - 5.0 {
                return [
                    "ok": false,
                    "out_of_range": true,
                    "buffered_sec": round(bufferedSec * 10.0) / 10.0,
                    "error": "目标时刻早于当前音频缓存起点（已缓存约 \(Int(round(bufferedSec))) 秒）",
                ]
            }
            winStart = targetCenter - clampedDur * 0.5
            winEnd = targetCenter + clampedDur * 0.5
            if winEnd > latestTs {
                winEnd = latestTs
                winStart = max(earliestTs, winEnd - clampedDur)
            }
            if winStart < earliestTs {
                winStart = earliestTs
                winEnd = min(latestTs, winStart + clampedDur)
            }
        }

        let selected = snapshot.filter { ($0.timestamp + $0.durationSec) >= winStart && $0.timestamp <= winEnd }
        guard !selected.isEmpty else {
            return [
                "ok": false,
                "buffered_sec": round(bufferedSec * 10.0) / 10.0,
                "error": "目标时间段内暂无缓存音频",
            ]
        }

        var totalSamples = 0
        var maxPeak: Float = 0
        var totalDur: Double = 0
        for c in selected {
            totalSamples += c.samples.count
            if c.peak > maxPeak { maxPeak = c.peak }
            totalDur += c.durationSec
        }
        let totalFrames = totalSamples / max(1, ch)
        guard totalFrames > 0 else {
            return [
                "ok": false,
                "buffered_sec": round(bufferedSec * 10.0) / 10.0,
                "error": "截取到的音频帧为空",
            ]
        }

        let outUrl = URL(fileURLWithPath: outPath)
        let tmpUrl = outUrl.deletingLastPathComponent()
            .appendingPathComponent(".cowatch_audio_\(UUID().uuidString).m4a")
        defer { try? FileManager.default.removeItem(at: tmpUrl) }

        guard let pcmFormat = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: sr,
            channels: AVAudioChannelCount(ch),
            interleaved: true
        ) else {
            return ["ok": false, "error": "无法创建音频 PCM 格式"]
        }

        let targetSampleRate = min(48_000.0, max(16_000.0, sr))
        let aacSettings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: targetSampleRate,
            AVNumberOfChannelsKey: ch,
            AVEncoderBitRateKey: 96_000,
        ]

        do {
            do {
                let audioFile = try AVAudioFile(
                    forWriting: tmpUrl,
                    settings: aacSettings,
                    commonFormat: .pcmFormatInt16,
                    interleaved: true
                )
                let outFormat = audioFile.processingFormat
                let needsConvert =
                    abs(pcmFormat.sampleRate - outFormat.sampleRate) > 1.0 ||
                    pcmFormat.channelCount != outFormat.channelCount ||
                    pcmFormat.commonFormat != outFormat.commonFormat ||
                    pcmFormat.isInterleaved != outFormat.isInterleaved
                var converter: AVAudioConverter? = nil
                if needsConvert {
                    guard let conv = AVAudioConverter(from: pcmFormat, to: outFormat) else {
                        try? FileManager.default.removeItem(at: tmpUrl)
                        return [
                            "ok": false,
                            "code": "ENCODE_ERROR",
                            "error": "无法创建音频格式转换器",
                        ]
                    }
                    converter = conv
                }
                for chunk in selected {
                    let frameCount = AVAudioFrameCount(chunk.samples.count / max(1, ch))
                    guard frameCount > 0,
                          let buf = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: frameCount) else {
                        continue
                    }
                    buf.frameLength = frameCount
                    if let dst = buf.int16ChannelData?[0] {
                        chunk.samples.withUnsafeBufferPointer { srcPtr in
                            if let base = srcPtr.baseAddress {
                                memcpy(dst, base, chunk.samples.count * MemoryLayout<Int16>.size)
                            }
                        }
                    }
                    if let conv = converter {
                        let ratio = outFormat.sampleRate / max(1.0, pcmFormat.sampleRate)
                        let outCapacity = AVAudioFrameCount(ceil(Double(frameCount) * ratio)) + 64
                        guard let outBuf = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: outCapacity) else {
                            continue
                        }
                        var provided = false
                        var convError: NSError? = nil
                        let status = conv.convert(to: outBuf, error: &convError) { _, outStatus in
                            if provided {
                                outStatus.pointee = .noDataNow
                                return nil
                            }
                            provided = true
                            outStatus.pointee = .haveData
                            return buf
                        }
                        if status == .error, let err = convError {
                            throw err
                        }
                        if outBuf.frameLength > 0 {
                            try audioFile.write(from: outBuf)
                        }
                    } else {
                        try audioFile.write(from: buf)
                    }
                }
            }
            // audioFile 已在作用域末尾释放，moov 尾标写完后原子移至目标路径
            if FileManager.default.fileExists(atPath: outUrl.path) {
                try? FileManager.default.removeItem(at: outUrl)
            }
            try FileManager.default.moveItem(at: tmpUrl, to: outUrl)
        } catch {
            return ["ok": false, "error": "编码伴看回溯音频失败: \(error.localizedDescription)"]
        }

        let hasAudio = maxPeak > 0.0005
        return [
            "ok": true,
            "path": outUrl.path,
            "duration_sec": round(totalDur * 10.0) / 10.0,
            "has_audio": hasAudio,
            "buffered_sec": round(bufferedSec * 10.0) / 10.0,
            "mime_type": "audio/mp4",
        ]
    }
}

#if canImport(ScreenCaptureKit)
@available(macOS 12.3, *)
final class WindowStreamManager: NSObject, SCStreamOutput, SCStreamDelegate {
    private let stateLock = NSLock()
    private let outputQueue = DispatchQueue(label: "cowatch.scstream.output", qos: .userInteractive)
    private let audioOutputQueue = DispatchQueue(label: "cowatch.scstream.audio", qos: .userInitiated)
    let audioRingBuffer = AudioRingBuffer(maxWindowSec: 62.0)
    private var audioEnabled: Bool = true
    private var stream: SCStream?
    private var activeWid: CGWindowID = 0
    private var activeWinSize: CGSize = .zero
    private var latestImage: CGImage?
    private var latestFrameTime: TimeInterval = 0
    // ScreenCaptureKit 在画面静止/暂停时仅推送 .idle 而不推送 .complete，单独记录心跳避免误判流卡死
    private var lastHeartbeatTime: TimeInterval = 0
    private var frameSeq: UInt64 = 0
    private var streamErrored: Bool = false
    private var lastStreamError: String = ""
    private var firstFrameSem: DispatchSemaphore?

    func isAudioEnabled() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return audioEnabled
    }

    func setAudioEnabled(_ enabled: Bool) {
        stateLock.lock()
        let changed = (audioEnabled != enabled)
        audioEnabled = enabled
        let currentStream = stream
        let currentSize = activeWinSize
        stateLock.unlock()

        if !enabled {
            audioRingBuffer.clear()
        }
        guard changed, let s = currentStream, currentSize.width > 10, currentSize.height > 10 else {
            return
        }
        let newCfg = makeStreamConfig(for: currentSize, captureAudio: enabled)
        let sem = DispatchSemaphore(value: 0)
        s.updateConfiguration(newCfg) { _ in
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 1.0)
    }

    func currentWindowId() -> CGWindowID {
        stateLock.lock()
        defer { stateLock.unlock() }
        return activeWid
    }

    func hasError() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return streamErrored
    }

    func lastErrorDescription() -> String {
        stateLock.lock()
        defer { stateLock.unlock() }
        return lastStreamError
    }

    func latestFrame() -> (image: CGImage, age: TimeInterval, heartbeatAge: TimeInterval, seq: UInt64)? {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard let img = latestImage else { return nil }
        let nowTs = Date().timeIntervalSince1970
        let age = max(0.0, nowTs - latestFrameTime)
        let hb = max(latestFrameTime, lastHeartbeatTime)
        let heartbeatAge = hb > 0 ? max(0.0, nowTs - hb) : age
        return (img, age, heartbeatAge, frameSeq)
    }

    private func makeStreamConfig(for winSize: CGSize, captureAudio: Bool? = nil) -> SCStreamConfiguration {
        let rawW = max(2.0, Double(winSize.width))
        let rawH = max(2.0, Double(winSize.height))
        // 保持最高 2x Retina 清晰度，同时将宽度封顶在 1920px，兼顾小字幕锐度与低 GPU/内存开销
        let scale = min(2.0, 1920.0 / rawW)
        let capW = max(2, Int(round(rawW * scale)) & ~1)
        let capH = max(2, Int(round(rawH * scale)) & ~1)
        let cfg = SCStreamConfiguration()
        cfg.width = capW
        cfg.height = capH
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: 4) // 4 fps 推送
        cfg.queueDepth = 4
        cfg.showsCursor = false
        let wantAudio = captureAudio ?? isAudioEnabled()
        if #available(macOS 13.0, *) {
            cfg.capturesAudio = wantAudio
            cfg.excludesCurrentProcessAudio = true
            cfg.sampleRate = 48_000
            cfg.channelCount = 2
        }
        return cfg
    }

    func ensureStream(wid: CGWindowID, expectedSize: CGSize? = nil) -> Bool {
        stateLock.lock()
        let alreadyRunning = (stream != nil && activeWid == wid && !streamErrored)
        let oldSize = activeWinSize
        let existingStream = stream
        stateLock.unlock()

        if alreadyRunning {
            if let exp = expectedSize,
               exp.width > 100, exp.height > 100,
               (abs(exp.width - oldSize.width) > 24 || abs(exp.height - oldSize.height) > 24),
               let s = existingStream {
                let newCfg = makeStreamConfig(for: exp)
                let sem = DispatchSemaphore(value: 0)
                var updateErr: Error? = nil
                s.updateConfiguration(newCfg) { err in
                    updateErr = err
                    sem.signal()
                }
                if sem.wait(timeout: .now() + 1.0) == .success && updateErr == nil {
                    stateLock.lock()
                    if self.stream === s {
                        activeWinSize = exp
                    }
                    stateLock.unlock()
                }
            }
            return true
        }

        stop()

        let contentSem = DispatchSemaphore(value: 0)
        var targetScWin: SCWindow? = nil
        var contentErr: Error? = nil
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, err in
            contentErr = err
            if let wins = content?.windows {
                targetScWin = wins.first(where: { $0.windowID == wid })
            }
            contentSem.signal()
        }
        let contentWait = contentSem.wait(timeout: .now() + 2.5)
        guard contentWait == .success, let scWin = targetScWin else {
            let reason: String
            if contentWait != .success {
                reason = "获取共享窗口列表超时"
            } else if let err = contentErr {
                let nsErr = err as NSError
                reason = "\(nsErr.domain)(\(nsErr.code)): \(err.localizedDescription)"
            } else {
                reason = "共享窗口列表中未找到 WindowID \(wid)"
            }
            stateLock.lock()
            self.lastStreamError = reason
            stateLock.unlock()
            return false
        }

        let winSize = expectedSize ?? scWin.frame.size
        let filter = SCContentFilter(desktopIndependentWindow: scWin)
        let cfg = makeStreamConfig(for: winSize)
        let newStream = SCStream(filter: filter, configuration: cfg, delegate: self)

        let firstSem = DispatchSemaphore(value: 0)
        // 先注册 self.stream 再调用 startCapture，避免首帧在 startCapture 回调前到达时被 self.stream === stream 丢弃
        stateLock.lock()
        self.stream = newStream
        self.activeWid = wid
        self.activeWinSize = winSize
        self.firstFrameSem = firstSem
        self.streamErrored = false
        self.lastStreamError = ""
        self.latestImage = nil
        self.latestFrameTime = 0
        self.lastHeartbeatTime = 0
        self.frameSeq = 0
        stateLock.unlock()

        do {
            try newStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: outputQueue)
            if #available(macOS 13.0, *) {
                try? newStream.addStreamOutput(self, type: .audio, sampleHandlerQueue: audioOutputQueue)
            }
        } catch {
            let nsErr = error as NSError
            stateLock.lock()
            if self.stream === newStream {
                self.stream = nil
                self.activeWid = 0
                self.activeWinSize = .zero
            }
            self.firstFrameSem = nil
            self.lastStreamError = "添加输出失败 \(nsErr.domain)(\(nsErr.code)): \(error.localizedDescription)"
            stateLock.unlock()
            return false
        }

        let startSem = DispatchSemaphore(value: 0)
        var startErr: Error? = nil
        newStream.startCapture { err in
            startErr = err
            startSem.signal()
        }
        let startWait = startSem.wait(timeout: .now() + 2.5)
        guard startWait == .success, startErr == nil else {
            let reason: String
            if startWait != .success {
                reason = "startCapture 超时"
            } else if let err = startErr {
                let nsErr = err as NSError
                reason = "\(nsErr.domain)(\(nsErr.code)): \(err.localizedDescription)"
            } else {
                reason = "startCapture 未知错误"
            }
            stateLock.lock()
            if self.stream === newStream {
                self.stream = nil
                self.activeWid = 0
                self.activeWinSize = .zero
                self.latestImage = nil
                self.latestFrameTime = 0
                self.lastHeartbeatTime = 0
                self.frameSeq = 0
            }
            self.firstFrameSem = nil
            self.lastStreamError = reason
            stateLock.unlock()
            // 主动停止可能延迟启动成功的孤儿流，并短暂等待释放避免与 screencapture 冲突
            let orphanSem = DispatchSemaphore(value: 0)
            newStream.stopCapture { _ in orphanSem.signal() }
            _ = orphanSem.wait(timeout: .now() + 0.5)
            return false
        }

        // 若首帧在 startCapture 期间尚未到达，等待首帧到达（正常 < 100ms）
        stateLock.lock()
        let needWaitFirst = (self.latestImage == nil && self.firstFrameSem === firstSem)
        stateLock.unlock()
        if needWaitFirst {
            _ = firstSem.wait(timeout: .now() + 0.65)
        }
        stateLock.lock()
        if self.firstFrameSem === firstSem {
            self.firstFrameSem = nil
        }
        stateLock.unlock()
        return true
    }

    func stop() {
        stateLock.lock()
        let oldStream = stream
        stream = nil
        activeWid = 0
        activeWinSize = .zero
        latestImage = nil
        latestFrameTime = 0
        lastHeartbeatTime = 0
        frameSeq = 0
        streamErrored = false
        lastStreamError = ""
        let pendingSem = firstFrameSem
        firstFrameSem = nil
        stateLock.unlock()

        pendingSem?.signal()
        audioRingBuffer.clear()
        if let s = oldStream {
            let sem = DispatchSemaphore(value: 0)
            s.stopCapture { _ in sem.signal() }
            _ = sem.wait(timeout: .now() + 1.0)
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        autoreleasepool {
            if #available(macOS 13.0, *), type == .audio {
                stateLock.lock()
                let acceptAudio = (self.stream === stream && self.audioEnabled)
                stateLock.unlock()
                if acceptAudio {
                    audioRingBuffer.append(sampleBuffer: sampleBuffer)
                }
                return
            }
            guard type == .screen, CMSampleBufferIsValid(sampleBuffer) else { return }
            if let attachmentsArray = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
               let attachments = attachmentsArray.first,
               let rawStatus = attachments[.status] as? Int,
               let status = SCFrameStatus(rawValue: rawStatus),
               status != .complete {
                if status == .idle {
                    stateLock.lock()
                    if self.stream === stream {
                        self.lastHeartbeatTime = Date().timeIntervalSince1970
                    }
                    stateLock.unlock()
                }
                return
            }
            guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
            var cgImgOut: CGImage?
            let vtStatus = VTCreateCGImageFromCVPixelBuffer(pixelBuffer, options: nil, imageOut: &cgImgOut)
            guard vtStatus == noErr, let img = cgImgOut else { return }

            let nowTs = Date().timeIntervalSince1970
            stateLock.lock()
            guard self.stream === stream else {
                stateLock.unlock()
                return
            }
            self.latestImage = img
            self.latestFrameTime = nowTs
            self.lastHeartbeatTime = nowTs
            self.frameSeq &+= 1
            let sem = self.firstFrameSem
            self.firstFrameSem = nil
            stateLock.unlock()
            sem?.signal()
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        let nsErr = error as NSError
        let desc = "\(nsErr.domain)(\(nsErr.code)): \(error.localizedDescription)"
        stateLock.lock()
        if self.stream === stream {
            self.streamErrored = true
            self.lastStreamError = desc
        }
        let sem = self.firstFrameSem
        self.firstFrameSem = nil
        stateLock.unlock()
        sem?.signal()
    }
}
#endif

// 模式 D: 常驻守护子进程 (--daemon)，通过 stdin/stdout NDJSON 接收抓取指令，复用 ScreenCaptureKit 流与热态 Vision 模型
if args.count >= 2 && args[1] == "--daemon" {
    setbuf(stdout, nil)
    #if canImport(ScreenCaptureKit)
    var scManager: AnyObject? = nil
    if #available(macOS 12.3, *) {
        scManager = WindowStreamManager()
    }
    #endif

    struct CachedWinMeta {
        var wid: Int = 0
        var ownerPid: pid_t = 0
        var owner: String = ""
        var winTitle: String = ""
        var cleanWinTitle: String = ""
        var axDramaName: String = ""
        var axDocUrl: String = ""
        var metadataContentMode: String = ""
        var bounds: [String: Any] = [:]
        var onScreen: Bool = true
        var refreshedAt: TimeInterval = 0
    }

    var metaCache = CachedWinMeta()
    var prevFastCells: [Float]? = nil
    var lastFastFrameSeq: UInt64 = 0
    var lastFastWid: Int = 0
    var lastPromotedFastNorm: String = ""
    var lastPromotedFastAt: TimeInterval = 0
    var cachedIpcTrack: MpvTrackCacheEntry? = nil
    var lastObservedLiveTitle: String = ""
    var lastObservedLiveWid: Int = 0
    var sckFailedWids: [Int: TimeInterval] = [:]
    var sckStallStateByWid: [Int: (count: Int, lastAt: TimeInterval)] = [:]
    var sckHealthySinceByWid: [Int: TimeInterval] = [:]
    var sckLastProbeAtByWid: [Int: TimeInterval] = [:]
    var sckIncomparableCountByWid: [Int: Int] = [:]
    var sckWasInCooldownByWid: Set<Int> = []
    let sckStaleFallbackAge: TimeInterval = 2.2
    let sckIdleSanityCheckAge: TimeInterval = 10.0
    let sckHealthyResetSec: TimeInterval = 15.0

    func stopActiveStream() {
        #if canImport(ScreenCaptureKit)
        if #available(macOS 12.3, *), let mgr = scManager as? WindowStreamManager {
            let activeWid = Int(mgr.currentWindowId())
            if activeWid > 0 {
                // 流被停掉后必须重新累计连续健康时长，避免把中断前的时长拼进下一次恢复
                sckHealthySinceByWid.removeValue(forKey: activeWid)
                sckIncomparableCountByWid.removeValue(forKey: activeWid)
            }
            mgr.stop()
        }
        #endif
        prevFastCells = nil
        lastFastFrameSeq = 0
    }

    func captureViaScreencaptureFallback(wid: Int, outPath: String) -> (CGImage, CGImageSource, String)? {
        let tmpPath = "\(outPath).cap.tmp.\(ProcessInfo.processInfo.processIdentifier)"
        for attempt in 0..<2 {
            try? FileManager.default.removeItem(atPath: tmpPath)
            let task = Process()
            task.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
            task.arguments = ["-l", String(wid), "-x", "-o", "-t", "jpg", tmpPath]
            try? task.run()
            task.waitUntilExit()
            let url = URL(fileURLWithPath: tmpPath)
            if let src = CGImageSourceCreateWithURL(url as CFURL, nil),
               let cgImg = CGImageSourceCreateImageAtIndex(src, 0, nil) {
                return (cgImg, src, tmpPath)
            }
            try? FileManager.default.removeItem(atPath: tmpPath)
            if attempt == 0 {
                // 避免与 SCStream 启停或 WindowServer 瞬时切换冲突，短退避后重试一次
                usleep(120_000)
            }
        }
        return nil
    }

    func refreshWindowMetadata(wid: Int, forceFullMeta: Bool) -> (ok: Bool, error: String?, meta: CachedWinMeta) {
        let now = Date().timeIntervalSince1970
        let options = CGWindowListOption(arrayLiteral: .excludeDesktopElements)
        guard let windowList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
            return (false, "无法获取 macOS 窗口列表", metaCache)
        }
        guard let win = windowList.first(where: { ($0[kCGWindowNumber as String] as? Int) == wid }) else {
            return (false, "未找到 ID 为 \(wid) 的窗口，可能已关闭", metaCache)
        }

        let owner = win[kCGWindowOwnerName as String] as? String ?? ""
        let ownerPid = pid_t((win[kCGWindowOwnerPID as String] as? Int) ?? 0)
        let cgWinTitle = win[kCGWindowName as String] as? String ?? ""
        let bounds = win[kCGWindowBounds as String] as? [String: Any] ?? [:]
        let onScreen = win[kCGWindowIsOnscreen as String] as? Bool ?? false

        // 同窗口且 6 秒内已刷新过 AX/播放器元数据时，仅更新 bounds/onScreen，避免重复遍历 AX 树
        if !forceFullMeta && metaCache.wid == wid && (now - metaCache.refreshedAt) < 6.0 && !metaCache.owner.isEmpty {
            metaCache.bounds = bounds
            metaCache.onScreen = onScreen
            return (true, nil, metaCache)
        }

        var winTitle = cgWinTitle
        var axDocUrl = ""
        if isLocalVideoPlayerApp(owner) && ownerPid > 0 {
            let axMeta = getAXWindowMetaForPID(ownerPid, targetWid: CGWindowID(wid))
            axDocUrl = axMeta.documentUrl ?? ""
            if winTitle.isEmpty, let axT = axMeta.title, !axT.isEmpty {
                winTitle = axT
            }
        } else if (winTitle.isEmpty || winTitle == "youku-app") && ownerPid > 0 {
            if let axT = getAXTitleForPID(ownerPid, targetWid: CGWindowID(wid)), !axT.isEmpty {
                winTitle = axT
            }
        }

        let trimmedWinTitle = winTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        var cleanWinTitle = isGenericOrUtilityWindowTitle(trimmedWinTitle) ? "" : trimmedWinTitle
        if isLocalVideoPlayerApp(owner) && !cleanWinTitle.isEmpty {
            cleanWinTitle = cleanLocalMediaTitle(cleanWinTitle)
        }
        var axDramaName = ""
        var metadataContentMode = ""
        if cleanWinTitle.isEmpty && isIQIYIApp(owner),
           ownerPid > 0,
           let iqiyiTitle = getIQIYIPlayerTitleFromAX(pid: ownerPid, targetWid: CGWindowID(wid)),
           !iqiyiTitle.isEmpty {
            cleanWinTitle = iqiyiTitle
        } else if cleanWinTitle.isEmpty && isMGTVApp(owner),
                  ownerPid > 0,
                  let mgtvMeta = getMGTVPlayerTitleFromAX(pid: ownerPid, targetWid: CGWindowID(wid)),
                  !mgtvMeta.episodeTitle.isEmpty {
            cleanWinTitle = mgtvMeta.episodeTitle
            axDramaName = mgtvMeta.dramaName
        } else if cleanWinTitle.isEmpty && isTencentVideoApp(owner),
                  ownerPid > 0,
                  let tencentMeta = getTencentVideoPlayerMeta(pid: ownerPid, targetWid: CGWindowID(wid)),
                  !tencentMeta.episodeTitle.isEmpty {
            cleanWinTitle = tencentMeta.episodeTitle
            axDramaName = tencentMeta.dramaName
            metadataContentMode = tencentMeta.contentModeHint
        } else if cleanWinTitle.isEmpty && isFeiniuPlayerApp(owner), ownerPid > 0 {
            let feiniu = resolveFeiniuTitle(pid: ownerPid, targetWid: CGWindowID(wid))
            if !feiniu.title.isEmpty {
                cleanWinTitle = feiniu.title
            } else if metaCache.wid == wid && isFeiniuPlayerApp(metaCache.owner) && !metaCache.cleanWinTitle.isEmpty {
                // 控制栏自动隐藏且 MediaRemote 不可用时，保留同一窗口上一次已确认的片名
                cleanWinTitle = metaCache.cleanWinTitle
            }
        }

        metaCache = CachedWinMeta(
            wid: wid,
            ownerPid: ownerPid,
            owner: owner,
            winTitle: winTitle,
            cleanWinTitle: cleanWinTitle,
            axDramaName: axDramaName,
            axDocUrl: axDocUrl,
            metadataContentMode: metadataContentMode,
            bounds: bounds,
            onScreen: onScreen,
            refreshedAt: now
        )
        return (true, nil, metaCache)
    }

    while let rawLine = readLine() {
        autoreleasepool {
        let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return }
        guard let lineData = trimmed.data(using: .utf8),
              let req = (try? JSONSerialization.jsonObject(with: lineData)) as? [String: Any],
              let cmd = req["cmd"] as? String else {
            printCompactJSON(["error": "无效的 daemon JSON 指令"])
            return
        }

        if cmd == "quit" {
            stopActiveStream()
            printCompactJSON(["ok": true, "quit": true])
            exit(0)
        }
        if cmd == "ping" {
            var hasSck = false
            #if canImport(ScreenCaptureKit)
            if #available(macOS 12.3, *) { hasSck = true }
            #endif
            printCompactJSON(["ok": true, "pong": true, "has_sck": hasSck])
            return
        }
        if cmd == "stop_stream" {
            stopActiveStream()
            printCompactJSON(["ok": true, "stopped": true])
            return
        }
        if cmd == "set_audio_enabled" {
            let enabled = (req["enabled"] as? Bool) ?? true
            var statusPayload: [String: Any] = ["ok": true, "enabled": enabled]
            #if canImport(ScreenCaptureKit)
            if #available(macOS 12.3, *), let mgr = scManager as? WindowStreamManager {
                mgr.setAudioEnabled(enabled)
                statusPayload["audio"] = mgr.audioRingBuffer.status()
            }
            #endif
            printCompactJSON(statusPayload)
            return
        }
        if cmd == "audio_status" {
            #if canImport(ScreenCaptureKit)
            if #available(macOS 12.3, *), let mgr = scManager as? WindowStreamManager {
                var st = mgr.audioRingBuffer.status()
                st["ok"] = true
                st["enabled"] = mgr.isAudioEnabled()
                printCompactJSON(st)
                return
            }
            #endif
            printCompactJSON(["ok": true, "enabled": false, "buffered_sec": 0.0, "has_audio": false])
            return
        }
        if cmd == "extract_audio" {
            let secondsAgo = (req["seconds_ago"] as? NSNumber)?.doubleValue ?? 0.0
            let durationSec = (req["duration_sec"] as? NSNumber)?.doubleValue ?? 15.0
            let outPath = (req["out_path"] as? String) ?? "/tmp/cowatch_audio_clip_\(UUID().uuidString).m4a"
            #if canImport(ScreenCaptureKit)
            if #available(macOS 12.3, *), let mgr = scManager as? WindowStreamManager {
                if !mgr.isAudioEnabled() {
                    printCompactJSON(["ok": false, "disabled": true, "error": "伴看音频回溯缓存当前已关闭"])
                    return
                }
                let res = mgr.audioRingBuffer.extractToM4A(
                    secondsAgo: secondsAgo,
                    durationSec: durationSec,
                    outPath: outPath
                )
                printCompactJSON(res)
                return
            }
            #endif
            printCompactJSON(["ok": false, "error": "当前系统版本不支持伴看音频回溯"])
            return
        }
        guard cmd == "capture" else {
            printCompactJSON(["error": "未知的 daemon 指令: \(cmd)"])
            return
        }

        if let audioEnabledArg = req["audio_enabled"] as? Bool {
            #if canImport(ScreenCaptureKit)
            if #available(macOS 12.3, *), let mgr = scManager as? WindowStreamManager {
                mgr.setAudioEnabled(audioEnabledArg)
            }
            #endif
        }

        guard let wid = req["window_id"] as? Int, wid > 0 else {
            printCompactJSON(["error": "daemon capture 缺少有效 window_id"])
            return
        }

        let fastSub = (req["fast_sub"] as? Bool) ?? false
        let lastSub = (req["last_subtitle"] as? String) ?? ""
        let contentModeArg = ((req["mode"] as? String) ?? "auto").lowercased()
        let subtitleLangArg = normalizeSubtitleLang(req["subtitle_lang"] as? String)
        let compareWithRef = req["compare_with"] as? String
        let outImgPath = (req["out_path"] as? String) ?? "/tmp/cowatch_latest_frame.jpg"

        var windowRefs: [(label: String, path: String)] = []
        if let rawWinRefs = req["window_refs"] as? [[String: Any]] {
            for item in rawWinRefs {
                if let lb = item["label"] as? String, let p = item["path"] as? String {
                    windowRefs.append((label: lb, path: p))
                }
            }
        }
        var castRefs: [(name: String, path: String)] = []
        if let rawCastRefs = req["cast_refs"] as? [[String: Any]] {
            for item in rawCastRefs {
                if let nm = item["name"] as? String, let p = item["path"] as? String {
                    castRefs.append((name: nm, path: p))
                }
            }
        }

        let now = Date().timeIntervalSince1970
        var sckNotices: [String] = []
        func emitJSONWithNotices(_ dict: [String: Any]) {
            if sckNotices.isEmpty {
                printCompactJSON(dict)
                return
            }
            var out = dict
            out["sck_notices"] = sckNotices
            printCompactJSON(out)
        }

        var streamHealthy = false
        #if canImport(ScreenCaptureKit)
        if #available(macOS 12.3, *), let mgr = scManager as? WindowStreamManager {
            if let fr = mgr.latestFrame() {
                streamHealthy = (mgr.currentWindowId() == CGWindowID(wid) && !mgr.hasError() && fr.heartbeatAge <= sckStaleFallbackAge)
            }
        }
        #endif

        // 快速字幕帧且流健康、同窗口元信息 4 秒内新鲜时，直接跳过窗口列表查询
        let needMetaRefresh = !fastSub || !streamHealthy || metaCache.wid != wid || (now - metaCache.refreshedAt) >= 4.0
        if needMetaRefresh {
            let prevMetaWid = metaCache.wid
            let prevOnScreen = metaCache.onScreen
            let metaRes = refreshWindowMetadata(wid: wid, forceFullMeta: (metaCache.wid != wid || (now - metaCache.refreshedAt) >= 6.0))
            if !metaRes.ok {
                stopActiveStream()
                sckFailedWids.removeValue(forKey: wid)
                sckStallStateByWid.removeValue(forKey: wid)
                sckHealthySinceByWid.removeValue(forKey: wid)
                sckLastProbeAtByWid.removeValue(forKey: wid)
                sckIncomparableCountByWid.removeValue(forKey: wid)
                sckWasInCooldownByWid.remove(wid)
                emitJSONWithNotices(["error": metaRes.error ?? "未找到目标窗口"])
                return
            }
            // 窗口从离屏/切换空间回到当前屏幕时，若 SCStream 已长时间无新画面则主动重建流，避免静默卡死
            if prevMetaWid == wid && !prevOnScreen && metaCache.onScreen {
                #if canImport(ScreenCaptureKit)
                if #available(macOS 12.3, *), let mgr = scManager as? WindowStreamManager,
                   mgr.currentWindowId() == CGWindowID(wid) {
                    let maybeAge = mgr.latestFrame()?.age
                    let age = maybeAge ?? 999.0
                    if age > sckStaleFallbackAge {
                        if let actualAge = maybeAge {
                            sckNotices.append("ℹ️ 窗口回到当前屏幕且录屏画面已静止 \(String(format: "%.1f", actualAge))s，主动重建 ScreenCaptureKit 流")
                        } else {
                            sckNotices.append("ℹ️ 窗口回到当前屏幕且尚未收到首帧，主动重建 ScreenCaptureKit 流")
                        }
                        stopActiveStream()
                    }
                }
                #endif
            }
        }

        if lastFastWid != wid {
            prevFastCells = nil
            lastFastFrameSeq = 0
            lastFastWid = wid
        }

        let expectedW = (metaCache.bounds["Width"] as? Double) ?? 0
        let expectedH = (metaCache.bounds["Height"] as? Double) ?? 0
        let expectedSize: CGSize? = (expectedW > 100 && expectedH > 100) ? CGSize(width: expectedW, height: expectedH) : nil

        var capturedImg: CGImage? = nil
        var capturedSrc: CGImageSource? = nil
        var screencaptureTmpPath: String? = nil
        var captureSource = "screencapture"
        var curSeq: UInt64 = 0
        var staleSckFrame: CGImage? = nil
        var staleSckSeq: UInt64 = 0

        #if canImport(ScreenCaptureKit)
        if #available(macOS 12.3, *), let mgr = scManager as? WindowStreamManager {
            let cooldownUntil = sckFailedWids[wid] ?? 0
            if now >= cooldownUntil {
                if sckWasInCooldownByWid.remove(wid) != nil {
                    sckNotices.append("ℹ️ ScreenCaptureKit 冷却结束，正在尝试恢复常驻流")
                }
                if mgr.currentWindowId() == CGWindowID(wid) && mgr.hasError() {
                    sckHealthySinceByWid.removeValue(forKey: wid)
                    sckIncomparableCountByWid.removeValue(forKey: wid)
                    let errDesc = mgr.lastErrorDescription()
                    let detail = errDesc.isEmpty ? "未知原因" : errDesc
                    sckNotices.append("⚠️ ScreenCaptureKit 常驻流中断（\(detail)），正在尝试恢复")
                }
                let ensured = mgr.ensureStream(wid: CGWindowID(wid), expectedSize: expectedSize)
                if ensured {
                    if let fr = mgr.latestFrame() {
                        let isHeartbeatStale = fr.heartbeatAge > sckStaleFallbackAge
                        let lastProbeAt = sckLastProbeAtByWid[wid] ?? 0
                        let isIdleProbeDue = !fastSub && fr.age > sckIdleSanityCheckAge && (now - lastProbeAt) >= sckIdleSanityCheckAge
                        if !fastSub && (isHeartbeatStale || isIdleProbeDue) {
                            // 心跳中断 > 2.2s 或持续静止满 10s：做一次 screencapture 核验（.idle 心跳活跃时低频抽检，避免暂停期间反复误杀）
                            sckHealthySinceByWid.removeValue(forKey: wid)
                            staleSckFrame = fr.image
                            staleSckSeq = fr.seq
                            sckLastProbeAtByWid[wid] = now
                        } else {
                            capturedImg = fr.image
                            curSeq = fr.seq
                            captureSource = "sck_stream"
                            if fr.age <= sckStaleFallbackAge {
                                sckIncomparableCountByWid.removeValue(forKey: wid)
                                if let healthySince = sckHealthySinceByWid[wid] {
                                    if (now - healthySince) >= sckHealthyResetSec {
                                        sckStallStateByWid.removeValue(forKey: wid)
                                        sckFailedWids.removeValue(forKey: wid)
                                    }
                                } else {
                                    sckHealthySinceByWid[wid] = now
                                }
                            } else {
                                // 暂停或静止期间不保留健康起点，防止把暂停时长算进“连续健康 15s”
                                sckHealthySinceByWid.removeValue(forKey: wid)
                            }
                        }
                    }
                    // 若流已成功启动但窗口暂时静止尚未吐出首帧，本次由 screencapture 兜底，不拉黑且保留流供下一拍复用
                } else {
                    let errDesc = mgr.lastErrorDescription()
                    mgr.stop()
                    sckHealthySinceByWid.removeValue(forKey: wid)
                    sckIncomparableCountByWid.removeValue(forKey: wid)
                    let newCount = nextSckStallCount(prev: sckStallStateByWid[wid], now: now)
                    sckStallStateByWid[wid] = (count: newCount, lastAt: now)
                    let cd = sckCooldownSeconds(forCount: newCount)
                    sckFailedWids[wid] = now + cd
                    sckWasInCooldownByWid.insert(wid)
                    let detail = errDesc.isEmpty ? "未知原因" : errDesc
                    sckNotices.append("⚠️ ScreenCaptureKit 启动失败（\(detail)），暂退回截图兜底 \(Int(cd)) 秒后重试")
                }
            }
        }
        #endif

        if capturedImg == nil {
            if let fb = captureViaScreencaptureFallback(wid: wid, outPath: outImgPath) {
                if let staleImg = staleSckFrame {
                    switch compareImagesVisually(fb.0, staleImg) {
                    case .different:
                        // 窗口实际画面已变化但 SCStream 长时间未推送新帧：判定为真卡死，先重建一次，连续确认卡死再短退避冷却
                        sckIncomparableCountByWid.removeValue(forKey: wid)
                        capturedImg = fb.0
                        capturedSrc = fb.1
                        screencaptureTmpPath = fb.2
                        captureSource = "screencapture"
                        stopActiveStream()
                        let newCount = nextSckStallCount(prev: sckStallStateByWid[wid], now: now)
                        sckStallStateByWid[wid] = (count: newCount, lastAt: now)
                        if newCount >= 2 {
                            let cd = sckCooldownSeconds(forCount: newCount)
                            sckFailedWids[wid] = now + cd
                            sckWasInCooldownByWid.insert(wid)
                            sckNotices.append("⚠️ 检测到 ScreenCaptureKit 流连续 \(newCount) 次画面滞后，暂退回截图兜底 \(Int(cd)) 秒后自动恢复")
                        } else {
                            sckNotices.append("⚠️ 检测到 ScreenCaptureKit 流画面滞后，正在重建常驻流（第 1 次）")
                        }
                    case .incomparable:
                        // 窗口刚大幅缩放（宽高比变化 > 8%）：保留并使用新截图防止旧比例画面死锁，连续多次未追上再触发重建/退避
                        capturedImg = fb.0
                        capturedSrc = fb.1
                        screencaptureTmpPath = fb.2
                        captureSource = "screencapture"
                        let incCount = (sckIncomparableCountByWid[wid] ?? 0) + 1
                        if incCount >= 2 {
                            stopActiveStream()
                            let newCount = nextSckStallCount(prev: sckStallStateByWid[wid], now: now)
                            sckStallStateByWid[wid] = (count: newCount, lastAt: now)
                            if newCount >= 2 {
                                let cd = sckCooldownSeconds(forCount: newCount)
                                sckFailedWids[wid] = now + cd
                                sckWasInCooldownByWid.insert(wid)
                                sckNotices.append("⚠️ 窗口缩放后 ScreenCaptureKit 连续未更新至新比例，暂退回截图兜底 \(Int(cd)) 秒后自动恢复")
                            } else {
                                sckNotices.append("ℹ️ 窗口缩放后 ScreenCaptureKit 连续 \(incCount) 次未更新至新比例，正在重建常驻流")
                            }
                        } else {
                            sckIncomparableCountByWid[wid] = incCount
                        }
                    case .same:
                        // 核验后确认窗口画面确实静止/暂停：丢弃兜底截图并保留 SCStream 帧与音频缓存，避免尺寸微差污染对比
                        sckIncomparableCountByWid.removeValue(forKey: wid)
                        try? FileManager.default.removeItem(atPath: fb.2)
                        capturedImg = staleImg
                        curSeq = staleSckSeq
                        captureSource = "sck_stream"
                    }
                } else {
                    capturedImg = fb.0
                    capturedSrc = fb.1
                    screencaptureTmpPath = fb.2
                    captureSource = "screencapture"
                }
            } else if let staleImg = staleSckFrame {
                // 兜底截图瞬时失败但常驻流仍有最近帧时先复用旧帧，避免把暂停/偶发失败报成权限报错
                capturedImg = staleImg
                curSeq = staleSckSeq
                captureSource = "sck_stream"
            } else {
                emitJSONWithNotices([
                    "error": "截取窗口失败（WindowID: \(wid)，应用: \(metaCache.owner)），请检查「系统设置 -> 隐私与安全性 -> 屏幕录制」是否已授权",
                    "window_id": wid,
                    "owner": metaCache.owner,
                    "window_title": metaCache.winTitle
                ])
                return
            }
        }

        guard let cgImg = capturedImg else {
            if let tmpP = screencaptureTmpPath {
                try? FileManager.default.removeItem(atPath: tmpP)
            }
            printCompactJSON(["error": "获取窗口图像失败"])
            return
        }

        let knownTitleForMode = !metaCache.cleanWinTitle.isEmpty ? metaCache.cleanWinTitle : metaCache.axDramaName
        let modeArgForAnalysis = (contentModeArg == "auto" && !metaCache.metadataContentMode.isEmpty) ? metaCache.metadataContentMode : contentModeArg
        let effectiveMode = detectContentMode(title: knownTitleForMode, explicitMode: modeArgForAnalysis)

        let isLocalPlayer = isLocalVideoPlayerApp(metaCache.owner)
        let expectedTitleSnap = metaCache.cleanWinTitle.isEmpty ? metaCache.winTitle : metaCache.cleanWinTitle
        var preQueriedIpcState: LocalPlayerPlaybackState? = nil

        var promotedFromFast = false
        // 仅在 ScreenCaptureKit 常驻流下启用快通道预检；screencapture 回退直接走全量分析，避免双重 OCR
        if fastSub && captureSource == "sck_stream" {
            // 若 SCStream 未推送新帧（窗口画面完全静止），零开销直接返回
            if curSeq != 0 && curSeq == lastFastFrameSeq {
                emitJSONWithNotices([
                    "ok": true,
                    "fast_noop": true,
                    "window_id": wid,
                    "on_screen": metaCache.onScreen,
                    "capture_source": captureSource
                ])
                return
            }
            lastFastFrameSeq = curSeq

            // 本地播放器若已连通 mpv IPC 且激活了文本字幕轨，直接按 IPC sub-text / 暂停态判变，免跑底栏快速 OCR；
            // track-list 复用短期缓存（2s）避免快通道每 0.35s 拉取大 JSON，且 fast_noop 一并回传 ipc_playback 防滞后。
            if isLocalPlayer {
                let cacheFresh = (cachedIpcTrack != nil && (now - cachedIpcTrack!.fetchedAt) < 2.0)
                if cacheFresh {
                    preQueriedIpcState = queryMpvIpcPlaybackState(
                        expectedDocUrl: metaCache.axDocUrl.isEmpty ? nil : metaCache.axDocUrl,
                        expectedTitle: expectedTitleSnap,
                        includeTrackList: false,
                        cachedTrack: cachedIpcTrack
                    )
                    if let payload = preQueriedIpcState?.ipcPayload, !payload.trackListComplete {
                        // 文件路径变更导致缓存失配，补查一次完整 track-list
                        preQueriedIpcState = queryMpvIpcPlaybackState(
                            expectedDocUrl: metaCache.axDocUrl.isEmpty ? nil : metaCache.axDocUrl,
                            expectedTitle: expectedTitleSnap,
                            includeTrackList: true
                        )
                        if let fullPayload = preQueriedIpcState?.ipcPayload, fullPayload.trackListComplete {
                            cachedIpcTrack = MpvTrackCacheEntry(
                                path: fullPayload.path,
                                sidDisabled: fullPayload.sidDisabled,
                                activeSubTrack: fullPayload.activeSubTrack,
                                fetchedAt: now
                            )
                        }
                    }
                } else {
                    preQueriedIpcState = queryMpvIpcPlaybackState(
                        expectedDocUrl: metaCache.axDocUrl.isEmpty ? nil : metaCache.axDocUrl,
                        expectedTitle: expectedTitleSnap,
                        includeTrackList: true
                    )
                    if let fullPayload = preQueriedIpcState?.ipcPayload, fullPayload.trackListComplete {
                        cachedIpcTrack = MpvTrackCacheEntry(
                            path: fullPayload.path,
                            sidDisabled: fullPayload.sidDisabled,
                            activeSubTrack: fullPayload.activeSubTrack,
                            fetchedAt: now
                        )
                    }
                }
            }
            if let ipcStateFast = preQueriedIpcState,
               let ipcPayload = ipcStateFast.ipcPayload,
               !ipcPayload.trackListComplete {
                // 本拍 track-list 半包/超时：直接回传标记并跳过 OCR，避免在 emb:: 与 live:: 间震荡
                emitJSONWithNotices([
                    "ok": true,
                    "fast_noop": true,
                    "window_id": wid,
                    "on_screen": metaCache.onScreen,
                    "capture_source": captureSource,
                    "is_paused": ipcPayload.isPaused,
                    "playback_progress": ipcStateFast.progress,
                    "ipc_playback": ipcPayload.toDict()
                ])
                return
            }
            if let ipcStateFast = preQueriedIpcState,
               let ipcPayload = ipcStateFast.ipcPayload,
               ipcPayload.hasAuthoritativeTextSub {
                let ipcSubFlat = ipcPayload.subText
                    .replacingOccurrences(of: "\r\n", with: " ")
                    .replacingOccurrences(of: "\n", with: " ")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let lastSubFlat = lastSub
                    .replacingOccurrences(of: "\r\n", with: " ")
                    .replacingOccurrences(of: "\n", with: " ")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                // 权威文本字幕做精确字符串判变（不用面向 OCR 的模糊相似度/1.8s 防抖，防止吞掉短 A->B->A 台词）
                let shouldPromote = ipcPayload.isPaused || (!ipcSubFlat.isEmpty && ipcSubFlat != lastSubFlat)
                if !shouldPromote {
                    emitJSONWithNotices([
                        "ok": true,
                        "fast_noop": true,
                        "window_id": wid,
                        "on_screen": metaCache.onScreen,
                        "capture_source": captureSource,
                        "is_paused": ipcPayload.isPaused,
                        "playback_progress": ipcStateFast.progress,
                        "ipc_playback": ipcPayload.toDict()
                    ])
                    return
                }
                promotedFromFast = true
                lastPromotedFastNorm = normalizeSubtitleForFastDiff(ipcSubFlat, isVariety: (effectiveMode == "variety"))
                lastPromotedFastAt = now
                if metaCache.wid != wid || (now - metaCache.refreshedAt) >= 4.0 {
                    _ = refreshWindowMetadata(wid: wid, forceFullMeta: false)
                }
            } else {
                let fastRes = runFastSubtitleCheck(
                    on: cgImg,
                    effectiveMode: effectiveMode,
                    subtitleLang: subtitleLangArg,
                    prevCells: &prevFastCells
                )
                if fastRes.skipped {
                    emitJSONWithNotices([
                        "ok": true,
                        "fast_noop": true,
                        "window_id": wid,
                        "on_screen": metaCache.onScreen,
                        "capture_source": captureSource
                    ])
                    return
                }

                let fastJoined = fastRes.subtitles.joined(separator: " ")
                let fastNorm = normalizeSubtitleForFastDiff(fastJoined, isVariety: (effectiveMode == "variety"))
                let recentlyPromotedSame = !fastNorm.isEmpty
                    && fastNorm == lastPromotedFastNorm
                    && (now - lastPromotedFastAt) < 1.8
                let shouldPromote = fastRes.isPaused || (!recentlyPromotedSame && fastSubtitleLooksChanged(
                    fastJoined,
                    lastSubtitle: lastSub,
                    isVariety: (effectiveMode == "variety")
                ))
                if !shouldPromote {
                    emitJSONWithNotices([
                        "ok": true,
                        "fast_noop": true,
                        "window_id": wid,
                        "on_screen": metaCache.onScreen,
                        "subtitles": fastRes.subtitles,
                        "capture_source": captureSource
                    ])
                    return
                }
                promotedFromFast = true
                lastPromotedFastNorm = fastNorm
                lastPromotedFastAt = now
                // 提升为完整分析前，若窗口元信息过期则补刷一次
                if metaCache.wid != wid || (now - metaCache.refreshedAt) >= 4.0 {
                    _ = refreshWindowMetadata(wid: wid, forceFullMeta: false)
                }
            }
        } else {
            // 全量周期帧也同步更新 fast 序列号并清空旧像素网格，防止跨全量帧出现陈旧缓存
            if curSeq != 0 {
                lastFastFrameSeq = curSeq
            }
            prevFastCells = nil
        }

        // 全量帧或由快速字幕通道提升的帧：原子落盘 latest_frame.jpg 供关键帧/抠图复用
        var frameWriteOk = true
        if let tmpP = screencaptureTmpPath {
            if rename(tmpP, outImgPath) != 0 {
                frameWriteOk = saveCGImageAsJPEGAtomic(cgImg, to: outImgPath, quality: 0.85)
                try? FileManager.default.removeItem(atPath: tmpP)
            }
        } else {
            frameWriteOk = saveCGImageAsJPEGAtomic(cgImg, to: outImgPath, quality: 0.85)
        }

        // 优先 mpv IPC（提供毫秒级 time-pos + 选轨 + 实时字幕），未连通时再回退 MediaRemote
        let ipcState = isLocalPlayer
            ? (preQueriedIpcState ?? queryMpvIpcPlaybackState(
                expectedDocUrl: metaCache.axDocUrl.isEmpty ? nil : metaCache.axDocUrl,
                expectedTitle: expectedTitleSnap,
                includeTrackList: true
            ))
            : nil
        if let fullPayload = ipcState?.ipcPayload, fullPayload.trackListComplete {
            cachedIpcTrack = MpvTrackCacheEntry(
                path: fullPayload.path,
                sidDisabled: fullPayload.sidDisabled,
                activeSubTrack: fullPayload.activeSubTrack,
                fetchedAt: now
            )
        }
        let mrState = (isLocalPlayer && ipcState == nil)
            ? MediaRemoteBridge.shared.queryLocalPlayerState(
                targetPid: metaCache.ownerPid,
                expectedDocUrl: metaCache.axDocUrl.isEmpty ? nil : metaCache.axDocUrl,
                expectedTitle: expectedTitleSnap
            )
            : nil
        let liveLocalState = ipcState ?? mrState
        let iinaHist = isIINAApp(metaCache.owner)
            ? getIINAHistoryMeta(
                docUrl: metaCache.axDocUrl.isEmpty ? nil : metaCache.axDocUrl,
                title: metaCache.winTitle.isEmpty ? metaCache.cleanWinTitle : metaCache.winTitle
            )
            : nil
        if isLocalPlayer, let live = liveLocalState, !live.mediaTitle.isEmpty {
            let liveClean = cleanLocalMediaTitle(live.mediaTitle)
            if !liveClean.isEmpty && (lastObservedLiveWid != wid || liveClean != lastObservedLiveTitle) {
                lastObservedLiveWid = wid
                lastObservedLiveTitle = liveClean
                if liveClean != metaCache.cleanWinTitle {
                    _ = refreshWindowMetadata(wid: wid, forceFullMeta: true)
                    if metaCache.cleanWinTitle.isEmpty {
                        metaCache.cleanWinTitle = liveClean
                    }
                }
            }
        }
        let axPaused: Bool? = (isIINAApp(metaCache.owner) && liveLocalState == nil)
            ? isIINAPausedViaAXMenuBar(pid: metaCache.ownerPid)
            : nil
        let preKnownPaused = liveLocalState?.isPaused ?? axPaused ?? false

        let isFeiniu = isFeiniuPlayerApp(metaCache.owner)
        let feiniuLive = (isFeiniu && metaCache.ownerPid > 0)
            ? resolveFeiniuTitle(pid: metaCache.ownerPid, targetWid: CGWindowID(wid))
            : nil
        if let fn = feiniuLive, !fn.title.isEmpty {
            metaCache.cleanWinTitle = fn.title
        }
        let effectiveKnownTitle = !metaCache.cleanWinTitle.isEmpty ? metaCache.cleanWinTitle : metaCache.axDramaName
        let analysis = runAnalysis(
            on: cgImg,
            imageSource: capturedSrc,
            compareWith: compareWithRef,
            windowRefs: windowRefs,
            castRefs: castRefs,
            mode: modeArgForAnalysis,
            knownTitle: effectiveKnownTitle,
            subtitleLang: subtitleLangArg,
            isLocalPlayer: isLocalPlayer,
            knownDurationSec: iinaHist?.duration ?? 0.0,
            knownPaused: preKnownPaused
        )

        let trimmedHint = analysis.titleHint.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanTitleHint = isGenericOrUtilityWindowTitle(trimmedHint) ? "" : trimmedHint
        let liveTitleClean = (liveLocalState != nil && !liveLocalState!.mediaTitle.isEmpty) ? cleanLocalMediaTitle(liveLocalState!.mediaTitle) : ""
        let resolvedMetaTitle = !metaCache.cleanWinTitle.isEmpty ? metaCache.cleanWinTitle : liveTitleClean
        let titleFromOcr = resolvedMetaTitle.isEmpty && !cleanTitleHint.isEmpty
        let finalEpisodeTitle = resolvedMetaTitle.isEmpty ? cleanTitleHint : resolvedMetaTitle

        var finalProgress = (feiniuLive != nil && !feiniuLive!.progress.isEmpty)
            ? feiniuLive!.progress
            : ((liveLocalState != nil && !liveLocalState!.progress.isEmpty) ? liveLocalState!.progress : analysis.progress)
        if finalProgress.isEmpty, let hist = iinaHist,
           let wlStart = getIINAWatchLaterStart(md5: hist.md5, minMtimeEpoch: hist.playedAtEpoch) {
            finalProgress = hist.duration > 0
                ? "\(formatSecondsToHMS(wlStart)) / \(formatSecondsToHMS(hist.duration))"
                : formatSecondsToHMS(wlStart)
        }
        let finalIsPaused = analysis.isPaused || preKnownPaused

        var resDict: [String: Any] = [
            "window_id": wid,
            "owner": metaCache.owner,
            "window_title": metaCache.winTitle,
            "bounds": metaCache.bounds,
            "on_screen": metaCache.onScreen,
            "frame_path": outImgPath,
            "frame_write_ok": frameWriteOk,
            "episode_title": finalEpisodeTitle,
            "title_from_ocr": titleFromOcr,
            "content_mode": analysis.contentMode,
            "subtitle_lang": analysis.subtitleLang,
            "bilingual_detected": analysis.bilingualDetected,
            "playback_progress": finalProgress,
            "subtitles": analysis.subtitles,
            "scene_texts": analysis.sceneTexts,
            "is_scene_change": analysis.isSceneChange,
            "fp_revision": activeFeaturePrintRevision,
            "is_paused": finalIsPaused,
            "face_summary": analysis.faceSummary,
            "on_screen_characters": analysis.onScreenCharacters,
            "all_ocr": analysis.allTexts,
            "capture_source": captureSource,
            "promoted": promotedFromFast
        ]
        if !metaCache.axDramaName.isEmpty {
            resDict["drama_name"] = metaCache.axDramaName
        }
        if !metaCache.metadataContentMode.isEmpty {
            resDict["metadata_content_mode"] = metaCache.metadataContentMode
        }
        if let diff = analysis.visualDiff {
            resDict["visual_diff"] = diff
        }
        if let minW = analysis.minWindowDiff {
            resDict["min_window_diff"] = minW
            resDict["matched_window_label"] = analysis.matchedWindowLabel
        }
        if let ipcPayload = ipcState?.ipcPayload {
            resDict["ipc_playback"] = ipcPayload.toDict()
        }
        emitJSONWithNotices(resDict)
        }
    }

    stopActiveStream()
    exit(0)
}

// 模式 C0: 列出当前屏幕上所有可用的应用窗口 (--list-windows，含其他全屏桌面空间的视频窗口)
if args.count >= 2 && args[1] == "--list-windows" {
    let axMap = getRealAXWindows()
    let frontmostPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let options = CGWindowListOption(arrayLiteral: .excludeDesktopElements)
    guard let windowList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        jsonExit(["error": "无法获取 macOS 窗口列表", "windows": []])
    }
    var list: [[String: Any]] = []
    let systemApps: Set<String> = [
        "Window Server", "Dock", "Control Center", "Spotlight", "SystemUIServer",
        "Notification Center", "Wallpaper", "screencapture", "universalaccessd",
        "TextInputMenuAgent", "TextInputSwitcher", "CursorUIViewService"
    ]
    for (zIndex, w) in windowList.enumerated() {
        let wid = w[kCGWindowNumber as String] as? Int ?? 0
        let layer = w[kCGWindowLayer as String] as? Int ?? -1
        let axMeta = axMap[CGWindowID(wid)]
        let axTitle = axMeta?.title
        let isRealAXWin = (axMeta != nil)
        let isMinimized = axMeta?.minimized ?? false

        let owner = w[kCGWindowOwnerName as String] as? String ?? ""
        let cgName = w[kCGWindowName as String] as? String ?? ""
        let onScreen = w[kCGWindowIsOnscreen as String] as? Bool ?? false
        var resolvedTitle = axTitle ?? (cgName.isEmpty ? "" : cgName)
        if resolvedTitle == "youku-app" { continue }
        if isIQIYIApp(owner) && resolvedTitle.trimmingCharacters(in: .whitespacesAndNewlines) == "播放器",
           let pidInt = w[kCGWindowOwnerPID as String] as? Int,
           let iqiyiTitle = getIQIYIPlayerTitleFromAX(pid: pid_t(pidInt), targetWid: CGWindowID(wid)),
           !iqiyiTitle.isEmpty {
            resolvedTitle = iqiyiTitle
        } else if isMGTVApp(owner) && genericWinTitles.contains(resolvedTitle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()),
                  let pidInt = w[kCGWindowOwnerPID as String] as? Int,
                  let mgtvMeta = getMGTVPlayerTitleFromAX(pid: pid_t(pidInt), targetWid: CGWindowID(wid)),
                  !mgtvMeta.episodeTitle.isEmpty {
            resolvedTitle = mgtvMeta.episodeTitle
        } else if isTencentVideoApp(owner) && genericWinTitles.contains(resolvedTitle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()),
                  let pidInt = w[kCGWindowOwnerPID as String] as? Int,
                  let tencentMeta = getTencentVideoPlayerMeta(pid: pid_t(pidInt), targetWid: CGWindowID(wid)),
                  !tencentMeta.episodeTitle.isEmpty {
            resolvedTitle = tencentMeta.episodeTitle
        } else if isFeiniuPlayerApp(owner) && genericWinTitles.contains(resolvedTitle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()),
                  let pidInt = w[kCGWindowOwnerPID as String] as? Int {
            let feiniu = resolveFeiniuTitle(pid: pid_t(pidInt), targetWid: CGWindowID(wid))
            if !feiniu.title.isEmpty {
                resolvedTitle = feiniu.title
            }
        }
        let appMatch = matchVideoApp(owner: owner, title: resolvedTitle)
        let isVideoApp = appMatch.isVideo

        // 允许层级：普通层 (0)、系统真实活动窗口 (AX)，或带标题的置顶/画中画视频窗口 (0...500)
        if layer < 0 || layer > 500 { continue }
        if layer != 0 && !isRealAXWin && !(isVideoApp && !resolvedTitle.isEmpty) { continue }

        let bounds = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
        let width = bounds["Width"] as? Double ?? 0
        let height = bounds["Height"] as? Double ?? 0
        if width < 300 || height < 200 { continue }

        if systemApps.contains(owner) { continue }

        let alpha = w[kCGWindowAlpha as String] as? Double ?? 1.0
        let ownerPIDForHide = w[kCGWindowOwnerPID as String] as? Int
        let isAppHidden = ownerPIDForHide.flatMap { NSRunningApplication(processIdentifier: pid_t($0))?.isHidden } ?? false
        let trimmedResolvedTitle = resolvedTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasSpecificTitle = !trimmedResolvedTitle.isEmpty && !isGenericOrUtilityWindowTitle(trimmedResolvedTitle)
        // 关键过滤：非当前屏幕且不在 AXWindows 中时，排除隐藏/关闭残留图层；
        // 但豁免跨桌面/全屏空间中的可见视频窗口（Electron 等播放器在非当前 Space 常不出现在 AXWindows 中）
        let allowOffspaceVideo =
            isVideoApp &&
            !isMinimized &&
            !isAppHidden &&
            alpha > 0.01 &&
            layer == 0 &&
            (
                hasSpecificTitle ||
                (appMatch.ownerMatch && width >= 900 && height >= 500)
            )
        if !onScreen && !isRealAXWin && !allowOffspaceVideo {
            continue
        }

        let ownerPID = w[kCGWindowOwnerPID as String] as? Int
        let bundleId = ownerPID.flatMap { NSRunningApplication(processIdentifier: pid_t($0))?.bundleIdentifier } ?? ""
        let isFrontmostApp = (frontmostPID != nil && ownerPID == Int(frontmostPID!))

        list.append([
            "window_id": wid,
            "owner": owner,
            "bundle_id": bundleId,
            "title": resolvedTitle,
            "width": Int(width),
            "height": Int(height),
            "on_screen": onScreen,
            "minimized": isMinimized,
            "is_video": isVideoApp,
            "owner_match": appMatch.ownerMatch,
            "z_index": zIndex,
            "is_frontmost_app": isFrontmostApp,
            "bounds": bounds
        ])
    }
    jsonExit(["success": true, "windows": list])
}

// 模式 C: 窗口截图 -> OCR & 视觉差分检测 (支持 --window-id <wid>、--window-query <query> / --app <app>、--mode auto|drama|variety、--compare-with <ref.jpg>、--window-ref <label> <path>、--cast-ref <name> <path>)
let modeCArgs = parseCliArgs(args, startIndex: 1)
let targetWid = modeCArgs.targetWid
let targetQuery = modeCArgs.targetQuery
let compareWithRef = modeCArgs.compareWith
let contentModeArg = modeCArgs.contentMode
let subtitleLangArg = modeCArgs.subtitleLang
let windowRefs = modeCArgs.windowRefs
let castRefs = modeCArgs.castRefs
let outImgPath = modeCArgs.positionals.last ?? "/tmp/cowatch_latest_frame.jpg"

var axMap: [CGWindowID: AXWindowMeta] = [:]
let options = CGWindowListOption(arrayLiteral: .excludeDesktopElements)
guard let windowList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
    jsonExit(["error": "无法获取 macOS 窗口列表"])
}

var targetWindow: [String: Any]? = nil

if let wid = targetWid {
    // 优先根据明确指定的 Window ID 匹配（支持跨桌面空间，跳过全系统 AX 慢速扫描）
    targetWindow = windowList.first(where: { ($0[kCGWindowNumber as String] as? Int) == wid })
    if targetWindow == nil {
        jsonExit(["error": "未找到 ID 为 \(wid) 的窗口，可能已关闭"])
    }
} else if let query = targetQuery, !query.isEmpty {
    // 根据指定的名称/标题关键词匹配时，才拉取 AX 窗口标题
    axMap = getRealAXWindows()
    let q = query.lowercased()
    var maxScore: Double = 0
    for window in windowList {
        let wid = window[kCGWindowNumber as String] as? Int ?? 0
        let layer = window[kCGWindowLayer as String] as? Int ?? -1
        let axMeta = axMap[CGWindowID(wid)]
        let axTitle = axMeta?.title
        let isRealAXWin = (axMeta != nil)
        let isMinimized = axMeta?.minimized ?? false

        let owner = (window[kCGWindowOwnerName as String] as? String ?? "").lowercased()
        let cgName = window[kCGWindowName as String] as? String ?? ""
        let name = (axTitle ?? cgName).lowercased()

        if layer < 0 || layer > 500 { continue }
        if layer != 0 && !isRealAXWin && name.isEmpty { continue }

        let bounds = window[kCGWindowBounds as String] as? [String: Any] ?? [:]
        let w = bounds["Width"] as? Double ?? 0
        let h = bounds["Height"] as? Double ?? 0
        if w < 200 || h < 150 { continue }

        if owner.contains(q) || name.contains(q) {
            let onScreen = window[kCGWindowIsOnscreen as String] as? Bool ?? false
            var score = w * h
            if onScreen { score *= 5.0 }
            if isMinimized { score *= 0.05 }
            if !name.isEmpty { score *= 1.3 }
            // 针对芒果TV等将独立播放窗口命名为 "Window" 的加权，优先锁定播放窗口而非大厅选集页
            if isMGTVApp(owner) {
                if name.lowercased() == "window" { score *= 10.0 }
                if layer > 0 { score *= 2.0 }
            }
            if isIQIYIApp(owner) {
                if name == "播放器" { score *= 10.0 }
                else if name == "爱奇艺" || name == "小窗" { score *= 0.2 }
            }
            if isTencentVideoApp(owner), let pidInt = window[kCGWindowOwnerPID as String] as? Int {
                if isTencentVideoLobbyWindow(pid: pid_t(pidInt), targetWid: CGWindowID(wid)) {
                    score *= 0.15
                } else {
                    score *= 8.0
                }
            }
            if score > maxScore {
                maxScore = score
                targetWindow = window
            }
        }
    }
    if targetWindow == nil {
        jsonExit(["error": "未找到包含关键词 \"\(query)\" 的窗口"])
    }
} else {
    // 默认自动匹配常用视频播放器与网页
    if axMap.isEmpty { axMap = getRealAXWindows() }
    let genericWinNames: Set<String> = [
        "热门独播", "优酷", "youku", "window", "播放器", "小窗",
        "爱奇艺", "iqiyi", "芒果tv", "芒果", "mgtv",
        "腾讯视频", "tencentvideo", "哔哩哔哩", "bilibili", "b站",
        "飞牛播放器"
    ]
    var maxScore: Double = 0

    for (zIndex, window) in windowList.enumerated() {
        let wid = window[kCGWindowNumber as String] as? Int ?? 0
        let layer = window[kCGWindowLayer as String] as? Int ?? -1
        let axMeta = axMap[CGWindowID(wid)]
        let axTitle = axMeta?.title
        let isRealAXWin = (axMeta != nil)
        let isMinimized = axMeta?.minimized ?? false

        let owner = window[kCGWindowOwnerName as String] as? String ?? ""
        let cgName = window[kCGWindowName as String] as? String ?? ""
        let name = axTitle ?? cgName
        if name == "youku-app" { continue }

        let appMatch = matchVideoApp(owner: owner, title: name)
        let isVideoApp = appMatch.isVideo
        let ownerMatch = appMatch.ownerMatch

        if layer < 0 || layer > 500 { continue }
        if layer != 0 && !isRealAXWin && !(isVideoApp && !name.isEmpty) { continue }

        let bounds = window[kCGWindowBounds as String] as? [String: Any] ?? [:]
        let w = bounds["Width"] as? Double ?? 0
        let h = bounds["Height"] as? Double ?? 0
        if w < 300 || h < 200 { continue }
        if isMinimized { continue }

        let onScreen = window[kCGWindowIsOnscreen as String] as? Bool ?? false
        let alpha = window[kCGWindowAlpha as String] as? Double ?? 1.0
        let ownerPIDForHide = window[kCGWindowOwnerPID as String] as? Int
        let isAppHidden = ownerPIDForHide.flatMap { NSRunningApplication(processIdentifier: pid_t($0))?.isHidden } ?? false
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasSpecificName = !trimmedName.isEmpty && !isGenericOrUtilityWindowTitle(trimmedName)

        // 过滤非活动界面的后台挂起/隐藏页面，但豁免跨桌面/全屏空间中的可见视频窗口
        let allowOffspaceVideo =
            isVideoApp &&
            !isMinimized &&
            !isAppHidden &&
            alpha > 0.01 &&
            layer == 0 &&
            (
                hasSpecificName ||
                (ownerMatch && w >= 900 && h >= 500)
            )
        if !onScreen && !isRealAXWin && !allowOffspaceVideo { continue }

        if isVideoApp {
            var score = w * h
            if ownerMatch { score *= 5.0 } // 优先匹配播放器进程本身
            if onScreen { score *= 10.0 }  // 优先匹配当前可见窗口
            if !name.isEmpty { score *= 1.5 }
            // 若带有具体剧集名称（非大厅广告/通用占位标题/本地播放器工具窗），给最高优先级权重
            if !name.isEmpty && !name.contains("热门独播") && !genericWinNames.contains(name.lowercased()) && !isGenericOrUtilityWindowTitle(name) {
                score *= 3.0
            }
            if isIINAApp(owner) && isIINAUtilityWindowTitle(name) {
                score *= 0.05
            }
            // 针对芒果TV：播放窗口在 macOS 下固定命名为 "Window"
            if isMGTVApp(owner) {
                if name.lowercased() == "window" { score *= 10.0 }
                if layer > 0 { score *= 2.0 }
            }
            // 针对爱奇艺：独立播放窗口固定命名为 "播放器"，降权大厅主窗与小窗
            if isIQIYIApp(owner) {
                if name == "播放器" { score *= 10.0 }
                else if name == "爱奇艺" || name == "小窗" { score *= 0.2 }
            }
            // 针对腾讯视频：大厅主窗带 SearchField/logo，降权大厅、加权独立播放窗
            if isTencentVideoApp(owner), let pidInt = window[kCGWindowOwnerPID as String] as? Int {
                if isTencentVideoLobbyWindow(pid: pid_t(pidInt), targetWid: CGWindowID(wid)) {
                    score *= 0.15
                } else {
                    score *= 8.0
                }
            }
            if name.contains("热门独播") {
                score *= 0.1 // 降权大厅主页，保留作为兜底
            }
            score *= (1.0 + 0.15 / Double(zIndex + 1))
            if score > maxScore {
                maxScore = score
                targetWindow = window
            }
        }
    }

    if targetWindow == nil {
        jsonExit(["error": "未指定窗口，且未自动检测到正在播放的视频窗口（请运行 --list-windows 查看窗口列表并指定 --window-id）"])
    }
}

guard let win = targetWindow,
      let wid = win[kCGWindowNumber as String] as? Int else {
    jsonExit(["error": "未能锁定目标窗口"])
}

let owner = win[kCGWindowOwnerName as String] as? String ?? ""
let ownerPid = pid_t((win[kCGWindowOwnerPID as String] as? Int) ?? 0)
let isLocalPlayer = isLocalVideoPlayerApp(owner)
let cgWinTitle = win[kCGWindowName as String] as? String ?? ""
let bounds = win[kCGWindowBounds as String] as? [String: Any] ?? [:]
var winTitle = axMap[CGWindowID(wid)]?.title ?? cgWinTitle
var axDocUrl = ""
if isLocalPlayer && ownerPid > 0 {
    let axMeta = getAXWindowMetaForPID(ownerPid, targetWid: CGWindowID(wid))
    axDocUrl = axMeta.documentUrl ?? ""
    if winTitle.isEmpty, let axT = axMeta.title, !axT.isEmpty {
        winTitle = axT
    }
} else if (winTitle.isEmpty || winTitle == "youku-app") && ownerPid > 0 {
    if let axT = getAXTitleForPID(ownerPid, targetWid: CGWindowID(wid)), !axT.isEmpty {
        winTitle = axT
    }
}

let task = Process()
task.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
task.arguments = ["-l", String(wid), "-x", "-o", "-t", "jpg", outImgPath]
try? task.run()
task.waitUntilExit()

let url = URL(fileURLWithPath: outImgPath)
guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
      let cgImg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
    jsonExit([
        "error": "截取窗口失败（WindowID: \(wid)，应用: \(owner)），请检查「系统设置 -> 隐私与安全性 -> 屏幕录制」是否已授权",
        "window_id": wid,
        "owner": owner,
        "window_title": winTitle
    ])
}

let trimmedWinTitle = winTitle.trimmingCharacters(in: .whitespacesAndNewlines)
var cleanWinTitle = isGenericOrUtilityWindowTitle(trimmedWinTitle) ? "" : trimmedWinTitle
if isLocalPlayer && !cleanWinTitle.isEmpty {
    cleanWinTitle = cleanLocalMediaTitle(cleanWinTitle)
}
var axDramaName = ""
var metadataContentMode = ""
var feiniuAXProgress = ""
if cleanWinTitle.isEmpty && isIQIYIApp(owner),
   ownerPid > 0,
   let iqiyiTitle = getIQIYIPlayerTitleFromAX(pid: ownerPid, targetWid: CGWindowID(wid)),
   !iqiyiTitle.isEmpty {
    cleanWinTitle = iqiyiTitle
} else if cleanWinTitle.isEmpty && isMGTVApp(owner),
          ownerPid > 0,
          let mgtvMeta = getMGTVPlayerTitleFromAX(pid: ownerPid, targetWid: CGWindowID(wid)),
          !mgtvMeta.episodeTitle.isEmpty {
    cleanWinTitle = mgtvMeta.episodeTitle
    axDramaName = mgtvMeta.dramaName
} else if cleanWinTitle.isEmpty && isTencentVideoApp(owner),
          ownerPid > 0,
          let tencentMeta = getTencentVideoPlayerMeta(pid: ownerPid, targetWid: CGWindowID(wid)),
          !tencentMeta.episodeTitle.isEmpty {
    cleanWinTitle = tencentMeta.episodeTitle
    axDramaName = tencentMeta.dramaName
    metadataContentMode = tencentMeta.contentModeHint
} else if cleanWinTitle.isEmpty && isFeiniuPlayerApp(owner), ownerPid > 0 {
    let feiniu = resolveFeiniuTitle(pid: ownerPid, targetWid: CGWindowID(wid))
    if !feiniu.title.isEmpty {
        cleanWinTitle = feiniu.title
    }
    feiniuAXProgress = feiniu.progress
}

let expectedTitleSnapOneshot = cleanWinTitle.isEmpty ? winTitle : cleanWinTitle
let ipcState = isLocalPlayer
    ? queryMpvIpcPlaybackState(
        expectedDocUrl: axDocUrl.isEmpty ? nil : axDocUrl,
        expectedTitle: expectedTitleSnapOneshot
    )
    : nil
let mrState = (isLocalPlayer && ipcState == nil)
    ? MediaRemoteBridge.shared.queryLocalPlayerState(
        targetPid: ownerPid,
        expectedDocUrl: axDocUrl.isEmpty ? nil : axDocUrl,
        expectedTitle: expectedTitleSnapOneshot
    )
    : nil
let liveLocalState = ipcState ?? mrState
let iinaHist = isIINAApp(owner)
    ? getIINAHistoryMeta(
        docUrl: axDocUrl.isEmpty ? nil : axDocUrl,
        title: winTitle.isEmpty ? cleanWinTitle : winTitle
    )
    : nil
if isLocalPlayer, let live = liveLocalState, !live.mediaTitle.isEmpty {
    let liveClean = cleanLocalMediaTitle(live.mediaTitle)
    if cleanWinTitle.isEmpty && !liveClean.isEmpty {
        cleanWinTitle = liveClean
    }
}
let axPaused: Bool? = (isIINAApp(owner) && liveLocalState == nil)
    ? isIINAPausedViaAXMenuBar(pid: ownerPid)
    : nil
let preKnownPaused = liveLocalState?.isPaused ?? axPaused ?? false

let knownTitleForMode = !cleanWinTitle.isEmpty ? cleanWinTitle : axDramaName
let modeArgForAnalysis = (contentModeArg == "auto" && !metadataContentMode.isEmpty) ? metadataContentMode : contentModeArg
let analysis = runAnalysis(
    on: cgImg,
    imageSource: src,
    compareWith: compareWithRef,
    windowRefs: windowRefs,
    castRefs: castRefs,
    mode: modeArgForAnalysis,
    knownTitle: knownTitleForMode,
    subtitleLang: subtitleLangArg,
    isLocalPlayer: isLocalPlayer,
    knownDurationSec: iinaHist?.duration ?? 0.0,
    knownPaused: preKnownPaused
)

let trimmedHint = analysis.titleHint.trimmingCharacters(in: .whitespacesAndNewlines)
let cleanTitleHint = isGenericOrUtilityWindowTitle(trimmedHint) ? "" : trimmedHint
// 优先使用播放器原生/AX 元数据标题，仅当无有效标题时才回退到画面内 OCR 识别
let titleFromOcr = cleanWinTitle.isEmpty && !cleanTitleHint.isEmpty
let finalEpisodeTitle = cleanWinTitle.isEmpty ? cleanTitleHint : cleanWinTitle
var finalProgress = !feiniuAXProgress.isEmpty
    ? feiniuAXProgress
    : ((liveLocalState != nil && !liveLocalState!.progress.isEmpty) ? liveLocalState!.progress : analysis.progress)
if finalProgress.isEmpty, let hist = iinaHist,
   let wlStart = getIINAWatchLaterStart(md5: hist.md5, minMtimeEpoch: hist.playedAtEpoch) {
    finalProgress = hist.duration > 0
        ? "\(formatSecondsToHMS(wlStart)) / \(formatSecondsToHMS(hist.duration))"
        : formatSecondsToHMS(wlStart)
}
let finalIsPaused = analysis.isPaused || preKnownPaused

var resDict: [String: Any] = [
    "window_id": wid,
    "owner": owner,
    "window_title": winTitle,
    "bounds": bounds,
    "frame_path": outImgPath,
    "episode_title": finalEpisodeTitle,
    "title_from_ocr": titleFromOcr,
    "content_mode": analysis.contentMode,
    "subtitle_lang": analysis.subtitleLang,
    "bilingual_detected": analysis.bilingualDetected,
    "playback_progress": finalProgress,
    "subtitles": analysis.subtitles,
    "scene_texts": analysis.sceneTexts,
    "is_scene_change": analysis.isSceneChange,
    "fp_revision": activeFeaturePrintRevision,
    "is_paused": finalIsPaused,
    "face_summary": analysis.faceSummary,
    "on_screen_characters": analysis.onScreenCharacters,
    "all_ocr": analysis.allTexts
]
if !axDramaName.isEmpty {
    resDict["drama_name"] = axDramaName
}
if !metadataContentMode.isEmpty {
    resDict["metadata_content_mode"] = metadataContentMode
}
if let diff = analysis.visualDiff {
    resDict["visual_diff"] = diff
}
if let minW = analysis.minWindowDiff {
    resDict["min_window_diff"] = minW
    resDict["matched_window_label"] = analysis.matchedWindowLabel
}
if let ipcPayload = ipcState?.ipcPayload {
    resDict["ipc_playback"] = ipcPayload.toDict()
}

jsonExit(resDict)
