import PhotosUI
import SwiftUI
struct ProbePhotoView: View {
  @State var item: PhotosPickerItem?
  var body: some View { PhotosPicker(selection: $item) { Text("pick") } }
}
@main struct ProbePhotoApp: App {
  var body: some Scene { WindowGroup { ProbePhotoView() } }
}
