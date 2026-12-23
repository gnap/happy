require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'HappyIosNetwork'
  s.version        = package['version']
  s.summary        = 'Native iOS networking policy and URLSessionWebSocketTask bridge for Happy.'
  s.description    = 'Configures the app-wide React Native NSURLSession and exposes URLSessionWebSocketTask to JavaScript.'
  s.license        = 'MIT'
  s.author         = 'Happy'
  s.homepage       = 'https://happy.engineering'
  s.platforms      = { :ios => '16.4' }
  s.source         = { :git => 'https://github.com/slopus/happy.git', :tag => s.version.to_s }
  s.swift_version  = '5.9'
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.dependency 'React-Core'

  s.source_files = '**/*.{h,m,mm,swift}'
end
