import type {OpticalLibrary} from './optical-library.ts';
const database = 'optical-workbench-v2',
  store = 'workspace';
export type StoredWorkspace = {draft?: string; library?: OpticalLibrary};
function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('Persistent browser storage is unavailable.'));
      return;
    }
    const request = indexedDB.open(database, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(store);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Close older workbench tabs and try again.'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}
export async function readWorkspace(): Promise<StoredWorkspace> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly'),
      table = tx.objectStore(store),
      draft = table.get('draft'),
      library = table.get('library');
    tx.oncomplete = () => {
      db.close();
      resolve({draft: draft.result, library: library.result});
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error ?? new Error('Could not read saved optical data.'));
    };
  });
}
export async function writeWorkspace(value: StoredWorkspace): Promise<void> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite'),
      table = tx.objectStore(store);
    for (const [key, data] of Object.entries(value)) if (data !== undefined) table.put(data, key);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error ?? new Error('Could not save optical data.'));
    };
  });
}
// Read and merge under one database transaction, including across browser tabs.
export async function updateStoredLibrary(
  update: (current: OpticalLibrary | undefined) => OpticalLibrary,
): Promise<OpticalLibrary> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite'),
      table = tx.objectStore(store),
      request = table.get('library');
    let next: OpticalLibrary, cause: unknown;
    request.onsuccess = () => {
      try {
        next = update(request.result);
        table.put(next, 'library');
      } catch (e) {
        cause = e;
        tx.abort();
      }
    };
    tx.oncomplete = () => {
      db.close();
      resolve(next);
    };
    tx.onabort = () => {
      db.close();
      reject(cause ?? tx.error ?? new Error('Could not update saved optical data.'));
    };
  });
}
