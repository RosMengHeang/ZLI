Pod::Spec.new do |s|
  s.name           = 'ZliPreviewTunnel'
  s.version        = '0.1.0'
  s.summary        = 'Local SOCKS5 preview tunnel and WKWebView for ZLI Remote'
  s.description    = 'Tunnels localhost dev server previews from a paired ZLI desktop to WKWebView.'
  s.author         = 'ZLI'
  s.homepage       = 'https://github.com/RosMengHeang/ZLI'
  s.platforms      = { :ios => '17.0' }
  s.source         = { :git => '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files   = '**/*.swift'
end
