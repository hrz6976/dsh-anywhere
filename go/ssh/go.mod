module dsh-browser/ssh-wasm

go 1.27.4

require (
	dsh-browser/remote-core v0.0.0
	golang.org/x/crypto/x509roots/fallback v0.0.0-20260113154411-7d0074ccc6f1
)

require (
	golang.org/x/crypto v0.59.1-0.20261204172400-d9f41beb107f // indirect
	golang.org/x/sys v0.50.0 // indirect
)

replace dsh-browser/remote-core => ../remote-core
