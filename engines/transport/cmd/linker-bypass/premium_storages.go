package main

// Public HTTPS storage roots shipped by AmneziaVPN 5.1.1.10 (arm64-v8a).
// These are the SDK's discovery locations, not the rotating gateway list.
// Source APK SHA-256: 35a7f15db595db2c4a5adb67a5dfd9f0c5a3a84feb55c53df8feaf57139066a9
// Keep lists and last working route outside the repository and UI.
var premiumPrimaryStores = []string{
	"https://storage.mwsapis.ru/lambda-list/",
	"https://s3.cloudruserapi.net/lambda-list/",
	"https://188.225.57.22/lambda-list/",
}

var premiumFallbackStores = []string{
	"https://s3.eu-north-1.amazonaws.com/amnezia/",
	"https://storage.googleapis.com/lambda-list/",
	"https://amnzstrg01.blob.core.windows.net/lambda-list/",
	"https://objectstorage.eu-zurich-1.oraclecloud.com/n/zrhfyaq6qxvh/b/lambda-list/o/",
}
