import { api } from './api.js';

const listeners = {};

export const store = {
  resources: [],
  tasks: [],
  events: [],
  lastEventId: 0,
  version: null,
  loaded: false,
};

export function on(name, fn) {
  (listeners[name] ||= new Set()).add(fn);
  return () => listeners[name].delete(fn);
}

export function emit(name, data) {
  for (const fn of [...(listeners[name] || [])]) fn(data);
}

export function setResources(list) {
  store.resources = list;
  store.loaded = true;
  emit('resources', list);
}

export const guests = () => store.resources.filter(r => r.type === 'qemu' || r.type === 'lxc');
export const nodes = () => store.resources.filter(r => r.type === 'node');
export const nodeName = () => (nodes()[0] || {}).node || 'localhost';
export const findGuest = (type, vmid) => store.resources.find(r => r.type === type && String(r.vmid) === String(vmid));
export const findStorage = id => store.resources.find(r => r.type === 'storage' && r.storage === id);
export const findNode = name => store.resources.find(r => r.type === 'node' && r.node === name);

export async function loadResources() {
  setResources(await api.get('/cluster/resources'));
}
