async function handleRequest(req, res) {
  const a = await fetch('/api/config');
  if (!a.ok) return;
  const b = await fetch('/api/config');
  res.send([a, b]);
}
