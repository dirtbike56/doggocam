/* Framework-free startup guard (ES5). Loaded as a classic script so it runs even
   when the app bundle cannot parse or execute, and replaces a blank page with a
   visible, credential-free error message. */
(function () {
  var shown = false;

  function show(title, detail) {
    if (shown) return;
    shown = true;
    var box = document.createElement('div');
    box.setAttribute('role', 'alert');
    box.style.cssText =
      'position:fixed;left:0;right:0;top:0;bottom:0;overflow:auto;padding:20px;z-index:2147483647;' +
      'background:#0b0d10;color:#e8edf2;font:16px -apple-system,Helvetica,Arial,sans-serif';
    var h = document.createElement('h2');
    h.style.cssText = 'margin:0 0 12px;font-size:20px;color:#ff5d5d';
    h.appendChild(document.createTextNode(title));
    var p = document.createElement('p');
    p.style.cssText = 'word-break:break-word;color:#8a97a5';
    p.appendChild(document.createTextNode(detail));
    var a = document.createElement('a');
    a.href = '/diag/';
    a.style.cssText = 'color:#4cc2ff';
    a.appendChild(document.createTextNode('Open diagnostics'));
    box.appendChild(h);
    box.appendChild(p);
    box.appendChild(a);
    (document.body || document.documentElement).appendChild(box);
  }

  window.addEventListener('error', function (e) {
    var src = e && e.target && e.target.src;
    if (src) {
      show('A required file failed to load', String(src));
    } else {
      show('DoggoCam failed to start', (e && e.message) || 'Unknown script error');
    }
  }, true);

  window.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason;
    if (!document.getElementById('root') || !document.getElementById('root').firstChild) {
      show('DoggoCam failed to start', String((r && r.message) || r || 'Unhandled promise rejection'));
    }
  });

  if (!('noModule' in document.createElement('script'))) {
    show('This browser is too old', 'DoggoCam needs a browser with ES module support (Safari 11 or newer).');
    return;
  }

  setTimeout(function () {
    var root = document.getElementById('root');
    if (root && !root.firstChild) {
      show('DoggoCam did not start', 'The app did not render within 10 seconds. A script may have failed or been blocked.');
    }
  }, 10000);
})();
