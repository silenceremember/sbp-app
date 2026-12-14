package app.sbp.platform

// A distinct class prevents manifest-merger collisions with Tauri's file provider.
class UpdateFileProvider : androidx.core.content.FileProvider()
