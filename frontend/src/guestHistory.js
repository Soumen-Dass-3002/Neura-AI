let connection;

function database() {
  if (!connection) {
    connection = new Promise((resolve, reject) => {
      const request = indexedDB.open('neura-guest', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('chats', { keyPath: 'id' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return connection;
}

async function transact(mode, operation) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('chats', mode);
    const request = operation(tx.objectStore('chats'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

export const loadChats = () => transact('readonly', store => store.getAll());
export const removeChat = id => transact('readwrite', store => store.delete(id));
export const saveChat = ({ id, title, timestamp, messages }) => transact('readwrite', store =>
  store.put({ id, title, timestamp, messages: messages.filter(m => !m.isStreaming) })
);
