/**
 * Converter pages: show the "you are offline" note while the browser reports
 * no connection. Conversion needs no network once the page has loaded (only
 * "Load a sample" downloads a file), so going offline is a simple way for
 * visitors to see that their files are not sent anywhere. The note text is in
 * each page's markup; this only shows or hides it.
 */
(() => {
  const note = document.getElementById("offline-note");
  if (!note) return;
  const update = () => {
    note.hidden = navigator.onLine !== false;
  };
  addEventListener("online", update);
  addEventListener("offline", update);
  update();
})();
