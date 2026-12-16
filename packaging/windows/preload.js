const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ShadowStreamElectron', {
    setNoAdsActive: (enabled) => {
        try {
            ipcRenderer.send('shadowstream:setNoAdsActive', Boolean(enabled));
        } catch (_) {}
    },
    triggerUpdate: () => ipcRenderer.invoke('shadowstream:triggerUpdate'),
});
