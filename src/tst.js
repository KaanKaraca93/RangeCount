/**
 * /tst kapısı: aynı uygulamanın TST ortamı. Canlı adresler (/api/...) etkilenmez.
 * TST_PLM_TENANT_ID ayarı yoksa kapı açılmaz. Kaynak dosyalar TST için ikinci kez yüklenir;
 * token ve önbellekler canlıyla paylaşılmaz. Yalnız TST tenant'ına ve costingDB'nin /tst kapısına çıkılır.
 */
const path = require('path');
const express = require('express');

const KOK = __dirname + path.sep;
const bizim = (k) => k.startsWith(KOK) || /[\\/]node_modules[\\/]axios[\\/]/.test(k);
const ayar = (ad) => process.env['TST_' + ad];

module.exports = function tstRouter(rotalar) {
  const tenant = ayar('PLM_TENANT_ID');
  if (!tenant) return null;
  if (!/_TST$/.test(tenant)) throw new Error('TST_PLM_TENANT_ID "_TST" ile bitmeli.');
  const costing = String(ayar('COSTINGDB_API_URL') || '').replace(/\/+$/, '');
  if (!/\/tst$/.test(costing)) throw new Error('TST_COSTINGDB_API_URL "/tst" ile bitmeli.');

  const sakli = {};
  Object.keys(require.cache).filter(bizim).forEach((k) => { sakli[k] = require.cache[k]; delete require.cache[k]; });
  const eskiOrtam = { ...process.env };
  try {
    process.env.NODE_ENV = 'test';
    process.env.COSTINGDB_API_URL = costing;
    process.env.PLM_TENANT_ID = tenant;
    process.env.PLM_PROVIDER_URL = `https://mingle-sso.eu1.inforcloudsuite.com:443/${tenant}/as/`;
    ['PLM_CLIENT_ID', 'PLM_CLIENT_SECRET', 'PLM_SERVICE_ACCOUNT_ACCESS_KEY', 'PLM_SERVICE_ACCOUNT_SECRET_KEY'].forEach((ad) => {
      if (!ayar(ad)) throw new Error('TST_' + ad + ' ayarı eksik.');
      process.env[ad] = ayar(ad);
    });

    const axios = require('axios');
    const sema = ayar('PLM_SCHEMA');
    axios.interceptors.request.use((istek) => {
      const url = String(istek.url);
      if (!url.includes(`/${tenant}/`) && !url.startsWith(costing + '/')) throw new Error('TST kapısı yalnız TST adreslerine istek atabilir.');
      if (sema && url.includes('/FASHIONPLM/')) istek.headers['x-fplm-schema'] = sema;
      return istek;
    });

    const router = express.Router();
    rotalar.forEach(([yol, dosya]) => router.use(yol, require(dosya)));
    return router;
  } finally {
    Object.keys(require.cache).filter(bizim).forEach((k) => { delete require.cache[k]; });
    Object.assign(require.cache, sakli);
    Object.keys(process.env).forEach((k) => { if (!(k in eskiOrtam)) delete process.env[k]; });
    Object.assign(process.env, eskiOrtam);
  }
};
