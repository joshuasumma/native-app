Pod::Spec.new do |s|
  s.name           = 'NoBackup'
  s.version        = '1.0.0'
  s.summary        = 'Keeps files out of the device backup'
  s.description    = 'Keeps files out of the iOS device backup'
  s.author         = 'DAEX'
  s.homepage       = 'https://docs.expo.dev/modules/'
  s.platforms      = {
    :ios => '16.4'
  }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  # Swift/Objective-C compatibility
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }

  s.source_files = "**/*.{h,m,mm,swift,hpp,cpp}"
end
