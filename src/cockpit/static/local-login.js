// The credential travels in a fragment so it never reaches HTTP logs or referrers.
const token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
if (token) {
  fetch("/auth/local", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  }).then((response) => {
    if (!response.ok) throw new Error("Sign-in failed. Run cockpit login again.");
    location.replace("/");
  }).catch((error) => { document.getElementById("status").textContent = error.message; });
}
