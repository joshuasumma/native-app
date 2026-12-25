import ExpoModulesCore

public class NoBackupModule: Module {
  public func definition() -> ModuleDefinition {
    Name("NoBackup")

    Function("exclude") { (path: String) throws in
      var url = URL(fileURLWithPath: path.replacingOccurrences(of: "file://", with: ""))
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try url.setResourceValues(values)
    }
  }
}
