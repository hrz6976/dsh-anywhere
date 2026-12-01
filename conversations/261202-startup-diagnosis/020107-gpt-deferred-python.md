# Install Python on first use

The cold-start profile recorded Python disk reads during ordinary Linux startup. The VM now installs the interpreter, third-party packages and PDF tools from separately hashed archives when a command or import requires them. The guest data disk holds completed installs. Concurrent requests share the installation and the calling terminal receives progress on stderr.

The package builder and manifest must ship alongside the guest launchers. Publish all three archives before deploying a shell that references them. The layered guest and Office tests cover imports inside bubblewrap and document conversion. The browser bridge regression checks the absence of Python requests during a core-only session.
