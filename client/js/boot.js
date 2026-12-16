// boot.js - classic (non-module) script that explains the two common ways the client fails to start:
// opening index.html from file:// (browsers refuse ES modules there) or a host that blocks module scripts.
// Licence: MIT.

(function () {
  var msg = document.getElementById('boot-msg');
  if (!msg) return;
  if (location.protocol === 'file:') {
    msg.textContent =
      'This client cannot run from a file:// URL because browsers block ES modules there. ' +
      'Serve the client/ folder over HTTP instead, for example: python3 -m http.server 8080 --directory client ' +
      'and open http://localhost:8080/. See README.md.';
    msg.className = 'banner banner-red';
    return;
  }
  setTimeout(function () {
    if (!document.documentElement.hasAttribute('data-ready')) {
      msg.textContent =
        'The application script did not start. Your browser or host may be blocking JavaScript modules ' +
        '(or a content-security policy). Open the developer console for details.';
      msg.className = 'banner banner-red';
    }
  }, 3000);
})();
