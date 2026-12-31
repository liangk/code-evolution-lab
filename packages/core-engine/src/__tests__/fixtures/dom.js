function renderList(items) {
  const list = document.getElementById('list');
  for (const item of items) {
    list.innerHTML += `<li>${item.id}</li>`;
  }
}
