#if canImport(SwiftUI) && canImport(UIKit)
import SwiftUI
import UIKit
import Foundation
#if canImport(PhotosUI)
import PhotosUI
#endif
#if canImport(AVFoundation) && canImport(AVKit)
@preconcurrency import AVFoundation
@preconcurrency import AVKit
#endif
#if canImport(Charts)
import Charts
#endif

struct MediaView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @State private var isBusy = false
    @State private var statusMessage: String?
    @State private var errorMessage: String?
    @State private var uploadedMedia: UploadedMedia?
    @State private var localImage: UIImage?
    @State private var remoteImageURL: URL?
    @State private var mediaPathInput = ""
    @State private var videoInput = ""
    @State private var probeResult: RangeProbeResult?
    @State private var probeTargetText = ""
    @State private var probeSamples: [ProbeSample] = []
    #if canImport(PhotosUI)
    @State private var pickedPhoto: PhotosPickerItem?
    #endif
    #if canImport(AVFoundation) && canImport(AVKit)
    @State private var player: AVPlayer?
    #endif

    var body: some View {
        Form {
            Section("Upload") {
                Button {
                    Task { await uploadGeneratedImage() }
                } label: {
                    Label("Generate and upload test PNG", systemImage: "photo.badge.plus")
                }
                .disabled(isBusy)

                #if canImport(PhotosUI)
                PhotosPicker(selection: $pickedPhoto, matching: .images) {
                    Label("Pick photo and upload", systemImage: "photo.on.rectangle")
                }
                .disabled(isBusy)
                .onChange(of: pickedPhoto) { _, item in
                    guard let item else { return }
                    Task { await uploadPickedPhoto(item) }
                }
                #endif

                Button {
                    Task { await uploadTestFile() }
                } label: {
                    Label("Upload test text file", systemImage: "doc.badge.plus")
                }
                .disabled(isBusy)

                if isBusy {
                    HStack {
                        ProgressView()
                        Text("Working")
                            .font(CtrlDesign.font("small"))
                    }
                }
                if let statusMessage {
                    Text(statusMessage)
                        .font(CtrlDesign.font("small"))
                        .foregroundStyle(CtrlDesign.color("conn-ok", scheme: colorScheme))
                        .textSelection(.enabled)
                }
                if let errorMessage {
                    Text(errorMessage)
                        .font(CtrlDesign.font("small"))
                        .foregroundStyle(CtrlDesign.color("danger", scheme: colorScheme))
                        .textSelection(.enabled)
                }
            }

            if let uploadedMedia {
                Section("Uploaded media") {
                    StatusLine(label: "Path", value: uploadedMedia.path, token: "fg")
                    StatusLine(label: "Name", value: uploadedMedia.name, token: "fg-dim")
                    StatusLine(label: "Bytes", value: "\(uploadedMedia.bytes)", token: "fg-dim")
                    StatusLine(label: "Kind", value: uploadedMedia.kind ?? "-", token: "fg-dim")
                    if let localImage {
                        Image(uiImage: localImage)
                            .resizable()
                            .scaledToFit()
                            .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
                    } else if let remoteImageURL {
                        RemoteMediaImage(url: remoteImageURL, headers: model.authorizationHeaders())
                            .frame(maxHeight: 220)
                    }
                }
            }

            Section("Image by URL") {
                TextField("/media/name.png or image name", text: $mediaPathInput)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .font(CtrlDesign.mono(12))
                Button {
                    loadImageFromInput()
                } label: {
                    Label("Load image", systemImage: "arrow.down.circle")
                }
                .disabled(mediaPathInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                if let remoteImageURL, localImage == nil {
                    RemoteMediaImage(url: remoteImageURL, headers: model.authorizationHeaders())
                        .frame(maxHeight: 220)
                }
            }

            Section("Video (AVPlayer Range)") {
                TextField("/media/name.mp4 or media name", text: $videoInput)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .font(CtrlDesign.mono(12))
                HStack {
                    Button {
                        loadVideo()
                    } label: {
                        Label("Load video", systemImage: "play.rectangle")
                    }
                    .disabled(videoInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    Spacer()
                    Button {
                        Task { await runRangeProbe() }
                    } label: {
                        Label("Probe Range", systemImage: "waveform.path.ecg")
                    }
                    .disabled(probeTargetURL == nil)
                }
                #if canImport(AVFoundation) && canImport(AVKit)
                if let player {
                    VideoPlayer(player: player)
                        .frame(height: 220)
                        .clipShape(RoundedRectangle(cornerRadius: CtrlDesign.radius("sm"), style: .continuous))
                    Button {
                        if player.timeControlStatus == .playing {
                            player.pause()
                        } else {
                            player.play()
                        }
                    } label: {
                        Label(player.timeControlStatus == .playing ? "Pause" : "Play", systemImage: player.timeControlStatus == .playing ? "pause.fill" : "play.fill")
                    }
                }
                #endif
            }

            Section("Probe diagnostics") {
                StatusLine(label: "Server", value: model.baseURLText, token: "fg-dim")
                StatusLine(label: "Auth", value: model.authStatus.label, token: "fg")
                StatusLine(label: "SSE", value: model.sseState.label, token: "fg")
                StatusLine(label: "Server time", value: model.serverTimeText, token: "fg-dim")
                StatusLine(label: "Clock offset", value: model.clockOffsetText, token: "fg-dim")
                StatusLine(label: "Time RTT", value: model.timeRTTText, token: "fg-dim")
                StatusLine(label: "Last topic", value: model.sseLastTopic ?? "-", token: "fg-dim")
                if !probeTargetText.isEmpty {
                    StatusLine(label: "Range target", value: probeTargetText, token: "fg-dim")
                }
                if let probeResult {
                    StatusLine(label: "Status", value: "\(probeResult.statusCode)", token: "accent")
                    StatusLine(label: "Content-Type", value: probeResult.contentType ?? "-", token: "fg-dim")
                    StatusLine(label: "Content-Range", value: probeResult.contentRange ?? "-", token: "fg-dim")
                    StatusLine(label: "Accept-Ranges", value: probeResult.acceptRanges ?? "-", token: "fg-dim")
                    StatusLine(label: "ETag", value: probeResult.etag ?? "-", token: "fg-dim")
                    StatusLine(label: "Bytes", value: "\(probeResult.byteCount)", token: "fg-dim")
                    StatusLine(label: "Elapsed", value: "\(probeResult.elapsedMs) ms", token: "fg-dim")
                }
                #if canImport(Charts)
                if !probeSamples.isEmpty {
                    ProbeLatencyChart(samples: probeSamples)
                }
                #endif
                Button {
                    Task { await runRangeProbe() }
                } label: {
                    Label("Run Range probe", systemImage: "waveform.path.ecg")
                }
                .disabled(probeTargetURL == nil || isBusy)
            }
        }
        .scrollContentBackground(.hidden)
        .background(CtrlDesign.color("bg", scheme: colorScheme))
    }

    private var probeTargetURL: URL? {
        let trimmedVideo = videoInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedVideo.isEmpty, let url = model.resolveMediaURL(trimmedVideo) {
            return url
        }
        let trimmedImage = mediaPathInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedImage.isEmpty, let url = model.resolveMediaURL(trimmedImage) {
            return url
        }
        if let uploadedMedia {
            return model.mediaURL(for: uploadedMedia.path)
        }
        return nil
    }

    private func uploadGeneratedImage() async {
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }
        guard let data = makeTestPNG() else {
            errorMessage = "Could not render test PNG"
            return
        }
        do {
            let media = try await model.uploadImage(data: data, mimeType: "image/png")
            uploadedMedia = media
            localImage = UIImage(data: data)
            remoteImageURL = model.mediaURL(for: media.path)
            statusMessage = "Uploaded image \(media.name) (\(media.bytes) bytes)"
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func uploadTestFile() async {
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }
        let text = "ctrl-ios-probe \(ISO8601DateFormatter().string(from: Date()))\n"
        guard let data = text.data(using: .utf8) else {
            errorMessage = "Could not encode test file"
            return
        }
        do {
            let media = try await model.uploadFile(data: data, name: "ctrl-probe.txt", mimeType: "text/plain")
            uploadedMedia = media
            localImage = nil
            remoteImageURL = nil
            statusMessage = "Uploaded file \(media.name) (\(media.bytes) bytes)"
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    #if canImport(PhotosUI)
    private func uploadPickedPhoto(_ item: PhotosPickerItem) async {
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }
        do {
            guard let raw = try await item.loadTransferable(type: Data.self),
                  let image = UIImage(data: raw),
                  let jpeg = image.jpegData(compressionQuality: 0.85) else {
                errorMessage = "Could not decode picked photo"
                return
            }
            let media = try await model.uploadImage(data: jpeg, mimeType: "image/jpeg")
            uploadedMedia = media
            localImage = image
            remoteImageURL = model.mediaURL(for: media.path)
            statusMessage = "Uploaded photo \(media.name) (\(media.bytes) bytes)"
            pickedPhoto = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }
    #endif

    private func loadImageFromInput() {
        errorMessage = nil
        let input = mediaPathInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = model.resolveMediaURL(input) else {
            errorMessage = "Invalid media path"
            return
        }
        localImage = nil
        remoteImageURL = url
        probeTargetText = url.absoluteString
    }

    private func loadVideo() {
        errorMessage = nil
        let input = videoInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = model.resolveMediaURL(input) else {
            errorMessage = "Invalid video path"
            return
        }
        probeTargetText = url.absoluteString
        #if canImport(AVFoundation) && canImport(AVKit)
        let headers = model.authorizationHeaders()
        let options: [String: Any] = ["AVURLAssetHTTPHeaderFieldsKey": headers]
        let asset = AVURLAsset(url: url, options: options)
        let item = AVPlayerItem(asset: asset)
        let newPlayer = AVPlayer(playerItem: item)
        player = newPlayer
        newPlayer.play()
        #endif
    }

    private func runRangeProbe() async {
        guard let url = probeTargetURL else {
            errorMessage = "No media URL to probe"
            return
        }
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }
        probeTargetText = url.absoluteString
        do {
            let result = try await model.probeRange(url: url, bytes: 1024)
            probeResult = result
            probeSamples.append(ProbeSample(id: probeSamples.count + 1, elapsedMs: result.elapsedMs, bytes: result.byteCount))
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func makeTestPNG() -> Data? {
        let size = CGSize(width: 480, height: 270)
        let renderer = UIGraphicsImageRenderer(size: size)
        let image = renderer.image { context in
            UIColor(red: 0.80, green: 0.29, blue: 0.16, alpha: 1).setFill()
            context.fill(CGRect(origin: .zero, size: size))
            UIColor(white: 1, alpha: 0.9).setFill()
            context.fill(CGRect(x: 24, y: 24, width: size.width - 48, height: size.height - 48))
            let title = "Ctrl iOS probe"
            let subtitle = ISO8601DateFormatter().string(from: Date())
            let titleAttributes: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 26, weight: .semibold),
                .foregroundColor: UIColor(red: 0.80, green: 0.29, blue: 0.16, alpha: 1)
            ]
            let subtitleAttributes: [NSAttributedString.Key: Any] = [
                .font: UIFont.monospacedSystemFont(ofSize: 12, weight: .regular),
                .foregroundColor: UIColor.darkGray
            ]
            title.draw(at: CGPoint(x: 48, y: 88), withAttributes: titleAttributes)
            subtitle.draw(at: CGPoint(x: 48, y: 132), withAttributes: subtitleAttributes)
        }
        return image.pngData()
    }
}

struct ProbeSample: Identifiable, Hashable, Sendable {
    let id: Int
    let elapsedMs: Int
    let bytes: Int
}

#if canImport(Charts)
struct ProbeLatencyChart: View {
    let samples: [ProbeSample]

    var body: some View {
        Chart(samples) { sample in
            BarMark(
                x: .value("Run", sample.id),
                y: .value("Milliseconds", sample.elapsedMs)
            )
        }
        .chartXAxis(.hidden)
        .chartYAxisLabel("ms")
        .frame(height: 140)
    }
}
#endif

struct RemoteMediaImage: View {
    let url: URL
    let headers: [String: String]
    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            } else if failed {
                Label("Image load failed", systemImage: "exclamationmark.triangle")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            } else {
                ProgressView()
                    .frame(maxWidth: .infinity, minHeight: 120)
            }
        }
        .task(id: url) {
            await load()
        }
    }

    private func load() async {
        failed = false
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        for (name, value) in headers {
            request.setValue(value, forHTTPHeaderField: name)
        }
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode),
                  let loaded = UIImage(data: data) else {
                failed = true
                return
            }
            image = loaded
        } catch {
            failed = true
        }
    }
}
#else
struct MediaPlaceholder {}
#endif
