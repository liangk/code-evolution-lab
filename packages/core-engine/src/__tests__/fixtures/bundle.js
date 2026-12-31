import _ from 'lodash';

export function showName(name) {
  document.getElementById('name').textContent = _.capitalize(name);
}
