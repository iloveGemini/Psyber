import 'dart:js_interop';

@JS('Blob')
extension type _JsBlob._(JSObject _) implements JSObject {
  external factory _JsBlob(JSArray<JSString> parts, _JsBlobOptions options);
}

extension type _JsBlobOptions._(JSObject _) implements JSObject {
  external factory _JsBlobOptions({JSString type});
}

@JS('URL')
extension type _JsUrl(JSObject _) implements JSObject {
  external static JSString createObjectURL(_JsBlob blob);
  external static void revokeObjectURL(JSString url);
}

@JS('document')
external _JsDocument? get _document;

extension type _JsDocument(JSObject _) implements JSObject {
  external _JsAnchorElement createElement(JSString tagName);
  external _JsNode? get body;
}

extension type _JsNode(JSObject _) implements JSObject {
  external void appendChild(_JsAnchorElement child);
  external void removeChild(_JsAnchorElement child);
}

extension type _JsAnchorElement(JSObject _) implements JSObject {
  external set href(JSString value);
  external set download(JSString value);
  external void click();
}

Future<String?> saveDiagnosticsBundlePlatform({
  required String filename,
  required String content,
}) async {
  try {
    final doc = _document;
    if (doc == null) return null;
    final blob = _JsBlob(
      <JSString>[content.toJS].toJS,
      _JsBlobOptions(type: 'application/json;charset=utf-8'.toJS),
    );
    final url = _JsUrl.createObjectURL(blob);
    final anchor = doc.createElement('a'.toJS);
    anchor.href = url;
    anchor.download = filename.toJS;
    final body = doc.body;
    body?.appendChild(anchor);
    anchor.click();
    body?.removeChild(anchor);
    _JsUrl.revokeObjectURL(url);
    return filename;
  } catch (_) {
    return null;
  }
}
