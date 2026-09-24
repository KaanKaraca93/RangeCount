const axios = require('axios');
const tokenService = require('./tokenService');
const PLM_CONFIG = require('../config/plm.config');
const COSTINGDB_CONFIG = require('../config/costingDb.config');
const plmLookupService = require('./plmLookupService');

const EXCLUDED_THEME_IDS = new Set([1172, 1240, 1239, 1169, 1168, 1167, 1166]);

const FASHION_PYRAMID_LOOKUP = {
  1: "İMAGE", 2: "FARKLI", 4: "NORMAL", 5: "ÇOK FARKLI",
  6: "Essentials", 7: "Basics", 8: "Fashion Core",
  9: "Fashion Newness", 10: "Fashion Wow", 11: "Styling Core",
  12: "Twist Signature", 13: "Twist Fashion", 14: "Iconic / Hero"
};

// Tema meta verisi (Alt_Sezon) IDM'den okunur ve nadiren değişir.
// PID bazında cache'lenir; aynı tema birden çok colorway tarafından paylaşılır.
const THEME_ALT_SEZON_TTL_MS = 30 * 60 * 1000; // 30 dakika
const themeAltSezonCache = new Map(); // themePid -> { value, loadedAt }

const normAltSezon = (v) => (v == null || v === '') ? null : String(v).trim().toUpperCase();

/**
 * Range Count Source V6.2 Service
 * V6 ile aynı mantık, tek fark:
 *   - Eşleştirme kriterinde FreeFieldThree yerine Alt_Sezon kullanılıyor.
 *   - Alt_Sezon PLM'de doğrudan yok; colorway temasının PID'si
 *     (StyleColorways.Theme.Description) → IDM /IDM/api/items/{pid} →
 *     attrs.attr[Alt_Sezon].value üzerinden çözülüyor.
 *   - Plan kaynağı: IpekyolCostingDB API'si
 *     (GET /api/option-plan-parametreleri?format=plan) — eski RangeSayacv6_2.xlsx
 *     yerine. Dönen JSON, Excel'in kolon adlarıyla birebir aynıdır.
 *   - Output: V6 ile aynı format, "faz" yerine "altSezon" alanı.
 */
class RangeCountSourceV6_2Service {
  constructor() {
    this.placeholders = [];
  }

  /**
   * Plan verisini (placeholder listesi) CostingDB API'sinden çeker.
   * Dönen satırlar RangeSayacv6_2.xlsx kolon adlarıyla birebir aynıdır.
   */
  async loadPlanData() {
    const url = `${COSTINGDB_CONFIG.baseUrl}${COSTINGDB_CONFIG.endpoints.optionPlan}`;
    try {
      const response = await axios.get(url, {
        headers: { 'Accept': 'application/json' },
        timeout: COSTINGDB_CONFIG.timeoutMs
      });
      const rows = Array.isArray(response.data) ? response.data : [];
      this.placeholders = rows;
      console.log(`✅ V6.2 Placeholder planı CostingDB API'sinden yüklendi: ${rows.length} satır`);
      return rows;
    } catch (error) {
      console.error(`❌ V6.2 plan verisi CostingDB API'sinden alınamadı (${url}): ${error.message}`);
      throw new Error(`Option Plan verisi CostingDB API'sinden alınamadı: ${error.message}`);
    }
  }

  /**
   * IDM'den tema PID'si için Alt_Sezon değerini çek (cache'li).
   * Tema PID'si colorway.Theme.Description alanında tutuluyor.
   */
  async fetchAltSezon(themePid) {
    if (!themePid) return null;

    const cached = themeAltSezonCache.get(themePid);
    if (cached && (Date.now() - cached.loadedAt) < THEME_ALT_SEZON_TTL_MS) {
      return cached.value;
    }

    try {
      const authHeader = await tokenService.getAuthorizationHeader();
      const url = `${PLM_CONFIG.ionApiUrl}/${PLM_CONFIG.tenantId}/IDM/api/items/${encodeURIComponent(themePid)}`;

      const response = await axios.get(url, {
        headers: { 'Authorization': authHeader, 'Accept': 'application/json' }
      });

      const attrs = response?.data?.item?.attrs?.attr || [];
      const found = attrs.find(a => a && (a.name === 'Alt_Sezon' || a.qual === 'Alt_Sezon'));
      const value = found && found.value != null ? String(found.value) : null;

      themeAltSezonCache.set(themePid, { value, loadedAt: Date.now() });
      return value;
    } catch (error) {
      // Hata olursa eşleştirme durmasın; Alt_Sezon boş kabul edilir.
      console.error(`❌ IDM Alt_Sezon okunamadı (${themePid}): ${error.message}`);
      return null;
    }
  }

  /**
   * Verilen benzersiz tema PID'leri için Alt_Sezon'u sınırlı eşzamanlılıkla çeker.
   * @returns {Promise<Object>} pid -> altSezon (string|null)
   */
  async loadAltSezonMap(pids, concurrency = 5) {
    const map = {};
    let cursor = 0;

    const worker = async () => {
      while (cursor < pids.length) {
        const pid = pids[cursor++];
        map[pid] = await this.fetchAltSezon(pid);
      }
    };

    const workerCount = Math.min(concurrency, pids.length) || 0;
    await Promise.all(Array.from({ length: workerCount }, worker));
    return map;
  }

  /**
   * Colorway'lere altSezon bilgisini (IDM'den) iliştirir.
   */
  async annotateAltSezon(styles) {
    const pids = new Set();
    styles.forEach(style => {
      (style.StyleColorways || []).forEach(cw => {
        if (!cw) return;
        const theme = cw.Theme || cw.theme;
        const pid = theme ? theme.Description : null;
        if (pid) pids.add(pid);
      });
    });

    console.log(`🎨 V6.2 — ${pids.size} benzersiz tema için IDM Alt_Sezon çekiliyor...`);
    const altSezonMap = await this.loadAltSezonMap([...pids]);

    styles.forEach(style => {
      (style.StyleColorways || []).forEach(cw => {
        if (!cw) return;
        const theme = cw.Theme || cw.theme;
        const pid = theme ? theme.Description : null;
        cw.altSezon = pid ? (altSezonMap[pid] || null) : null;
      });
    });
  }

  async fetchStylesFromPLM() {
    try {
      const authHeader = await tokenService.getAuthorizationHeader();
      const url = `${PLM_CONFIG.ionApiUrl}/${PLM_CONFIG.tenantId}/FASHIONPLM/odata2/api/odata2/Style`;

      const params = {
        // SeasonId filtresi yok — Excel'deki SeasonId ile matching yapılıyor
        '$filter': 'IsDeleted eq 0 and Status ne 103 and Status ne 1 and BrandId in (4,8) and DivisionId in (6,8)',
        '$select': 'StyleId,StyleCode,SeasonId,NumericValue1,Quantity',
        '$expand': [
          'MarketField3',
          'Brand',
          'SubCategory',
          'ProductSubSubCategory',
          'UserDefinedField5',
          // Theme($select=Id,Description) eklendi — Description = IDM PID (Alt_Sezon için)
          'StyleColorways($select=StyleColorwayId,Code,Name,ColorwayUserField1,FreeFieldOne,FreeFieldFive,FreeFieldThree,ThemeId;$expand=ColorwayUserDefinedField4,ColorwayUserDefinedField5,Theme($select=Id,Description);$filter=ColorwayStatus ne 4)',
          'StyleExtendedFieldValues($select=StyleId,Id,ExtFldId,NumberValue,CheckboxValue;$filter=ExtFldId eq a21b2b14-8ca3-49f2-8e80-b12823bf14a2 or ExtFldId eq 79cb5b20-3028-44d4-a85e-ed18c00af3c8;$orderby=ExtFldId;$expand=StyleExtendedFields($select=Name))'
        ].join(',')
      };

      console.log(`📞 V6.2 — PLM'den style verileri çekiliyor...`);

      const response = await axios.get(url, {
        headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
        params
      });

      const styles = response.data.value || [];
      console.log(`✅ PLM'den ${styles.length} style çekildi`);

      let totalColorways = 0;
      styles.forEach(s => { totalColorways += s.StyleColorways?.length || 0; });
      console.log(`📊 Toplam ${totalColorways} colorway bulundu`);

      return styles;
    } catch (error) {
      console.error('❌ PLM isteği hatası:', error.message);
      if (error.response) {
        console.error('Response status:', error.response.status);
        console.error('Response data:', JSON.stringify(error.response.data).substring(0, 500));
      }
      throw error;
    }
  }

  getExtendedFieldValue(style, extFldId) {
    if (!style.StyleExtendedFieldValues || !Array.isArray(style.StyleExtendedFieldValues)) return null;
    const field = style.StyleExtendedFieldValues.find(f => f.ExtFldId === extFldId);
    if (!field || !field.NumberValue) return null;
    const value = typeof field.NumberValue === 'string' ? parseFloat(field.NumberValue) : field.NumberValue;
    return value;
  }

  matchPlaceholder(placeholder, style, colorway) {
    // Sadece B cluster
    if (colorway.FreeFieldOne !== 'B') return false;
    if (EXCLUDED_THEME_IDS.has(colorway.ThemeId)) return false; // İptal tema

    // ── Eski kriterler ──────────────────────────────────
    if (!(style.Brand && style.Brand.Id === placeholder.BrandId)) return false;
    if (!(style.SubCategory && style.SubCategory.Id === placeholder.SubCategoryId)) return false;
    if (!(style.ProductSubSubCategory && style.ProductSubSubCategory.Id === placeholder.SubSubCategoryId)) return false;
    if (colorway.ColorwayUserField1 !== placeholder.CUD1) return false;
    if (!(colorway.ColorwayUserDefinedField4 && colorway.ColorwayUserDefinedField4.Id === placeholder.CUD4)) return false;
    if (!(colorway.ColorwayUserDefinedField5 && colorway.ColorwayUserDefinedField5.Id === placeholder.CUD5)) return false;
    if (!(style.UserDefinedField5 && style.UserDefinedField5.Id === placeholder.UDF5Id)) return false;

    // ── V6.2 kriterleri ─────────────────────────────────
    if (style.SeasonId !== placeholder.SeasonId) return false;
    // FreeFieldThree yerine Alt_Sezon (tema üzerinden IDM'den çözüldü)
    if (normAltSezon(colorway.altSezon) !== normAltSezon(placeholder.Alt_Sezon)) return false;

    return true;
  }

  async matchColorwaysToPlaceholders() {
    try {
      // Plan verisi (placeholder'lar) CostingDB API'sinden okunur.
      await this.loadPlanData();

      const plmStyles = await this.fetchStylesFromPLM();

      // Tema PID'lerinden Alt_Sezon'u çöz ve colorway'lere iliştir.
      await this.annotateAltSezon(plmStyles);

      // Görünen isimleri ID'den (tr-tr) çözmek için PLM lookup'larını yükle.
      // ID tek gerçek; isim her satırda buradan türetilir (PLM diline bağımsız, tutarlı).
      const lk = await plmLookupService.load();

      const results = [];
      const matchedColorwayIds = new Set();

      console.log(`\n🔄 ${this.placeholders.length} placeholder için eşleştirme yapılıyor...`);

      for (const placeholder of this.placeholders) {
        const matchedColorways = [];
        let foundMatch = false;

        for (const style of plmStyles) {
          if (foundMatch) break;
          if (!style.StyleColorways || !Array.isArray(style.StyleColorways)) continue;

          for (const colorway of style.StyleColorways) {
            if (!colorway) continue;
            if (matchedColorwayIds.has(colorway.StyleColorwayId)) continue;

            if (this.matchPlaceholder(placeholder, style, colorway)) {
              matchedColorways.push({
                styleCode: style.StyleCode,
                colorwayCode: colorway.Code,
                colorwayName: colorway.Name,
                freeFieldFive: colorway.FreeFieldFive || null,
                styleColorwayId: colorway.StyleColorwayId,
                altSezon: colorway.altSezon || null,
                psf: style.MarketField3 ? style.MarketField3.Name : null,
                onAdet: style.NumericValue1 || null,
                planlananAdet: style.Quantity || null,
                hedefMarkUp: this.getExtendedFieldValue(style, 'a21b2b14-8ca3-49f2-8e80-b12823bf14a2'),
                alimHedefFiyati: this.getExtendedFieldValue(style, '79cb5b20-3028-44d4-a85e-ed18c00af3c8')
              });
              matchedColorwayIds.add(colorway.StyleColorwayId);
              foundMatch = true;
              break;
            }
          }
        }

        results.push({
          marka: plmLookupService.name(lk, 'brand', placeholder.BrandId, placeholder.MARKA),
          brandId: placeholder.BrandId,
          opsiyonKodu: placeholder['Opsiyon Kodu'],
          urunGrubu: plmLookupService.name(lk, 'subCategory', placeholder.SubCategoryId, placeholder['ÜRÜN GRUBU']),
          subCategoryId: placeholder.SubCategoryId,
          urunAltGrup: plmLookupService.name(lk, 'subSubCategory', placeholder.SubSubCategoryId, placeholder['Ürün Alt Grup']),
          subSubCategoryId: placeholder.SubSubCategoryId,
          fashionPyramid: plmLookupService.name(lk, 'fashionPyramid', placeholder.CUD1, placeholder['Fashion Pyramid']),
          fashionPyramidId: placeholder.CUD1,
          lifeStyleGrup: plmLookupService.name(lk, 'lifeStyleGrup', placeholder.CUD4, placeholder['Life Style Grup']),
          lifeStyleGrupId: placeholder.CUD4,
          ft: plmLookupService.name(lk, 'koleksiyonTipi', placeholder.CUD5, placeholder.FT),
          ftId: placeholder.CUD5,
          segment: plmLookupService.name(lk, 'segment', placeholder.UDF5Id, placeholder.Segment),
          segmentId: placeholder.UDF5Id,
          // V6.2 ekleri
          seasonId: placeholder.SeasonId,
          altSezon: placeholder.Alt_Sezon,
          // Plan vs Gerçekleşen
          planOptionSay: 1,
          gerceklesenOptionSay: matchedColorways.length,
          gerceklesenUrunKodu: matchedColorways.map(c => c.styleCode).join(', '),
          gerceklesenRenkKodu: matchedColorways.map(c => c.colorwayCode).join(', '),
          gerceklesenRenkAdi: matchedColorways.map(c => c.colorwayName).join(', '),
          gerceklesenFreeFieldFive: matchedColorways.map(c => c.freeFieldFive).join(', '),
          gerceklesenPsf: matchedColorways.length > 0 ? matchedColorways[0].psf : null,
          gerceklesenOnAdet: matchedColorways.length > 0 ? matchedColorways[0].onAdet : null,
          gerceklesenPlanlananAdet: matchedColorways.length > 0 ? matchedColorways[0].planlananAdet : null,
          gerceklesenHedefMarkUp: matchedColorways.length > 0 ? matchedColorways[0].hedefMarkUp : null,
          gerceklesenAlimHedefFiyati: matchedColorways.length > 0 ? matchedColorways[0].alimHedefFiyati : null,
          gerceklesenDetay: matchedColorways
        });
      }

      console.log(`✅ ${results.length} placeholder için eşleştirme tamamlandı`);
      console.log(`📊 Toplam ${matchedColorwayIds.size} colorway eşleşti`);

      // Eşleşmeyen B-cluster colorway'ler (Plan=0, Gerçekleşen=1)
      console.log(`\n🔍 Planlanmayan B-cluster colorway'ler ekleniyor...`);
      let unmatchedCount = 0;

      for (const style of plmStyles) {
        if (!style.StyleColorways || !Array.isArray(style.StyleColorways)) continue;

        for (const colorway of style.StyleColorways) {
          if (!colorway) continue;
          if (colorway.FreeFieldOne !== 'B') continue;
          if (EXCLUDED_THEME_IDS.has(colorway.ThemeId)) continue; // İptal tema
          if (matchedColorwayIds.has(colorway.StyleColorwayId)) continue;

          unmatchedCount++;
          const fashionPyramidName = colorway.ColorwayUserField1 != null
            ? (FASHION_PYRAMID_LOOKUP[colorway.ColorwayUserField1] || `ID:${colorway.ColorwayUserField1}`)
            : null;

          results.push({
            marka: plmLookupService.name(lk, 'brand', style.Brand?.Id, style.Brand?.Name || null),
            brandId: style.Brand?.Id || null,
            opsiyonKodu: null,
            urunGrubu: plmLookupService.name(lk, 'subCategory', style.SubCategory?.Id, style.SubCategory?.Name || null),
            subCategoryId: style.SubCategory?.Id || null,
            urunAltGrup: plmLookupService.name(lk, 'subSubCategory', style.ProductSubSubCategory?.Id, style.ProductSubSubCategory?.Name || null),
            subSubCategoryId: style.ProductSubSubCategory?.Id || null,
            fashionPyramid: plmLookupService.name(lk, 'fashionPyramid', colorway.ColorwayUserField1, fashionPyramidName),
            fashionPyramidId: colorway.ColorwayUserField1 ?? null,
            lifeStyleGrup: plmLookupService.name(lk, 'lifeStyleGrup', colorway.ColorwayUserDefinedField4?.Id, colorway.ColorwayUserDefinedField4?.Name || null),
            lifeStyleGrupId: colorway.ColorwayUserDefinedField4?.Id || null,
            ft: plmLookupService.name(lk, 'koleksiyonTipi', colorway.ColorwayUserDefinedField5?.Id, colorway.ColorwayUserDefinedField5?.Name || null),
            ftId: colorway.ColorwayUserDefinedField5?.Id || null,
            segment: plmLookupService.name(lk, 'segment', style.UserDefinedField5?.Id, style.UserDefinedField5?.Name || null),
            segmentId: style.UserDefinedField5?.Id || null,
            // V6.2 ekleri
            seasonId: style.SeasonId || null,
            altSezon: colorway.altSezon || null,
            // Plan vs Gerçekleşen
            planOptionSay: 0,
            gerceklesenOptionSay: 1,
            gerceklesenUrunKodu: style.StyleCode,
            gerceklesenRenkKodu: colorway.Code,
            gerceklesenRenkAdi: colorway.Name,
            gerceklesenFreeFieldFive: colorway.FreeFieldFive || null,
            gerceklesenPsf: style.MarketField3?.Name || null,
            gerceklesenOnAdet: style.NumericValue1 || null,
            gerceklesenPlanlananAdet: style.Quantity || null,
            gerceklesenHedefMarkUp: this.getExtendedFieldValue(style, 'a21b2b14-8ca3-49f2-8e80-b12823bf14a2'),
            gerceklesenAlimHedefFiyati: this.getExtendedFieldValue(style, '79cb5b20-3028-44d4-a85e-ed18c00af3c8'),
            gerceklesenDetay: [{
              styleCode: style.StyleCode,
              colorwayCode: colorway.Code,
              colorwayName: colorway.Name,
              freeFieldFive: colorway.FreeFieldFive || null,
              styleColorwayId: colorway.StyleColorwayId,
              altSezon: colorway.altSezon || null,
              psf: style.MarketField3?.Name || null,
              onAdet: style.NumericValue1 || null,
              planlananAdet: style.Quantity || null,
              hedefMarkUp: this.getExtendedFieldValue(style, 'a21b2b14-8ca3-49f2-8e80-b12823bf14a2'),
              alimHedefFiyati: this.getExtendedFieldValue(style, '79cb5b20-3028-44d4-a85e-ed18c00af3c8')
            }]
          });
        }
      }

      console.log(`📊 ${unmatchedCount} planlanmamış colorway eklendi`);
      console.log(`✅ Toplam ${results.length} kayıt oluşturuldu\n`);

      return results;
    } catch (error) {
      console.error('❌ V6.2 eşleştirme hatası:', error.message);
      throw error;
    }
  }

  calculateSummary(data) {
    return {
      toplamPlanlanan: data.reduce((s, r) => s + r.planOptionSay, 0),
      toplamGerceklesen: data.reduce((s, r) => s + r.gerceklesenOptionSay, 0),
      fark: data.reduce((s, r) => s + r.gerceklesenOptionSay, 0) - data.reduce((s, r) => s + r.planOptionSay, 0),
      eslesen: data.filter(r => r.planOptionSay > 0 && r.gerceklesenOptionSay > 0).length,
      sadecePlanlanan: data.filter(r => r.planOptionSay > 0 && r.gerceklesenOptionSay === 0).length,
      sadaceGerceklesen: data.filter(r => r.planOptionSay === 0 && r.gerceklesenOptionSay > 0).length,
      toplamKayit: data.length
    };
  }
}

module.exports = new RangeCountSourceV6_2Service();
