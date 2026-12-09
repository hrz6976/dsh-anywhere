module dsh-browser/ssh-wasm

go 1.27.4

require (
	dsh-browser/remote-core v0.0.0
	github.com/gorilla/websocket v1.5.4-0.20250319132907-e064f32e3674
)

require (
	golang.org/x/crypto v0.59.1-0.20261204172400-d9f41beb107f // indirect
	golang.org/x/net v0.62.0 // indirect
	golang.org/x/sys v0.50.0 // indirect
)

replace dsh-browser/remote-core => ../remote-core
