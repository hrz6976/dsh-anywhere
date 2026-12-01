# Serve the installed application shell on return visits

The live trace showed that a controlled browser waited on the network for HTML before it could start. The service worker now serves the installed index for app navigations and checks for updates separately. A new worker activates only after the required shell files have been cached. The precache contains one copy of the index.

To verify a release, visit once online, wait for service worker control, and reopen the app offline. A fresh browser profile still needs the network for its first installation.
