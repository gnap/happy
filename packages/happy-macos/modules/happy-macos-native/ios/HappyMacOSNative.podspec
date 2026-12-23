require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'HappyMacOSNative'
  s.version        = package['version']
  s.summary        = 'AppKit-native replacements for Happy macOS.'
  s.description    = 'Clipboard, local notification, and microphone permission bridges backed by AppKit, UserNotifications, and AVFoundation.'
  s.license        = 'MIT'
  s.author         = 'Happy'
  s.homepage       = 'https://happy.engineering'
  s.platforms      = { :osx => '14.0' }
  s.source         = { :git => 'https://github.com/slopus/happy.git', :tag => s.version.to_s }
  s.swift_version  = '5.9'
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.dependency 'SDWebImage', '~> 5.21'

  s.source_files = '**/*.{h,m,mm,swift}'
end
