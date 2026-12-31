const axios = require('axios');
const tokenService = require('./tokenService');
const PLM_CONFIG = require('../config/plm.config');
const plmLookupService = require('./plmLookupService');

const EXCLUDED_THEME_IDS = new Set([1172, 1240, 1239, 1169, 1168, 1167, 1166]);

// PLM'den stiller sayfa sayfa çekilip her sayfa hemen satıra çevrilir; tüm
// sonucu (ham yanıt ~140 MB) tek seferde belleğe almak dyno'yu (512 MB)
// aşıp uygulamayı düşürüyordu (H10). Aynı anda STYLE_PAGES_IN_FLIGHT sayfa
// çekilir: bellek birkaç sayfayla sınırlı kalır, süre uzamaz (router 30 sn).
// Not: PLM $top'u nextLink vermeden keser; sayfalama $orderby + $skip ile yapılır.
const STYLE_PAGE_SIZE = Number(process.env.STYLE_COSTING_PAGE_SIZE) || 100;
const STYLE_PAGES_IN_FLIGHT = Number(process.env.STYLE_COSTING_PAGES_IN_FLIGHT) || 4;

// Tema meta verisi (Alt_Sezon vb.) IDM'den okunur ve nadiren değişir.
// PID bazında cache'lenir; aynı tema birden çok colorway tarafından paylaşılır.
const THEME_ATTR_TTL_MS = 30 * 60 * 1000; // 30 dakika
const themeAttrCache = new Map(); // themePid -> { altSezon, attributes, loadedAt }

const COLORWAY_USER_FIELD1_MAP = {
  15: 'Activewear',
  7:  'Basics',
  6:  'Essentials',
  8:  'Fashion Core',
  9:  'Fashion Newness',
  10: 'Fashion Wow',
  14: 'Iconic / Hero',
  11: 'Styling Core',
  13: 'Twist Fashion',
  12: 'Twist Signature',
  5:  'ÇOK FARKLI',
  2:  'FARKLI',
  1:  'IMAGE',
  4:  'NORMAL',
};

/**
 * Style Costing Service
 * Her colorway için maliyet bilgilerini getir (SupplierId=2)
 */
class StyleCostingService {
  /**
   * PLM'den style costing verilerinin bir sayfasını çek (StyleId sırasıyla).
   * SupplierId=2 (Hedef Maliyet) için tüm cost elements + extended fields
   */
  async fetchStyleCostingPage(skip, top) {
    try {
      const authHeader = await tokenService.getAuthorizationHeader();
      
      const url = `${PLM_CONFIG.ionApiUrl}/${PLM_CONFIG.tenantId}/FASHIONPLM/odata2/api/odata2/STYLE`;
      const params = {
        '$select': 'StyleId,StyleCode,NumericValue1,Quantity,DeliveryIdList,Remark,SeasonId,Status',
        '$filter': 'SeasonId in (11,20) and BrandId in (4,8) and DivisionId in (6,8) and Status ne 103 and Status ne 1',
        '$expand': 'UserDefinedField5($select=Id,Name),Season($select=Id,Name),StyleStatus($select=Id,Name),MarketField3($select=Name),MarketField5($select=Name),SubCategory($select=Id,Name),ProductSubSubCategory($select=Id,Name),Brand($select=Id,Name),Division($select=Id,Name,Code),StyleSupplier($select=Name),StyleBOO($select=Id;$expand=StyleBOLOperation($select=Id,OperationId,Sam;$filter=OperationId eq 1)),StyleColorways($select=StyleColorwayId,Code,Name,MinimumQuantity,Quantity,ColorwayStatus,ThemeId,ColorwayUserField1,ColorwayUserField5,FreeFieldOne,FreeFieldFive,FreeFieldThree;$expand=theme($select=Code,Name,Description),ColorwayUserDefinedField4($select=Id,Name);$filter=ColorwayStatus ne 4),StyleExtendedFieldValues($select=StyleId,Id,ExtFldId,NumberValue,CheckBoxValue;$expand=StyleExtendedFields($select=Name)),StyleCosting($expand=StyleCostElements($expand=StyleCostingSupplierVals),StyleCostSuppliers($expand=StyleSupplier($select=Id,SupplierId,Code,SupplierName));$select=Id,CostModelId,CurrencyId)'
        ,
        '$orderby': 'StyleId',
        '$top': top,
        '$skip': skip
      };

      const response = await axios.get(url, {
        headers: {
          'Authorization': authHeader,
          'Content-Type': 'application/json'
        },
        params: params
      });
      
      return response.data.value || [];
      
    } catch (error) {
      console.error('❌ PLM isteği hatası:', error.message);
      if (error.response) {
        console.error('Response status:', error.response.status);
        console.error('Response data:', JSON.stringify(error.response.data).substring(0, 500));
      }
      throw error;
    }
  }

  /**
   * IDM'den bir temanın tüm attribute'larını çek (Alt_Sezon dahil).
   * Tema PID'si colorway.theme.Description alanında tutuluyor.
   * @param {string} themePid IDM item id (theme.Description)
   * @returns {Promise<{altSezon: (string|null), attributes: Object}>}
   */
  async fetchThemeAttributes(themePid) {
    if (!themePid) return { altSezon: null, attributes: {} };

    const cached = themeAttrCache.get(themePid);
    if (cached && (Date.now() - cached.loadedAt) < THEME_ATTR_TTL_MS) {
      return { altSezon: cached.altSezon, attributes: cached.attributes };
    }

    try {
      const authHeader = await tokenService.getAuthorizationHeader();
      const url = `${PLM_CONFIG.ionApiUrl}/${PLM_CONFIG.tenantId}/IDM/api/items/${encodeURIComponent(themePid)}`;

      const response = await axios.get(url, {
        headers: { 'Authorization': authHeader, 'Accept': 'application/json' }
      });

      const attrArray = response?.data?.item?.attrs?.attr || [];
      const attributes = {};
      attrArray.forEach(a => {
        if (a && a.name != null) attributes[a.name] = a.value != null ? a.value : null;
      });
      const altSezon = attributes['Alt_Sezon'] != null ? attributes['Alt_Sezon'] : null;

      themeAttrCache.set(themePid, { altSezon, attributes, loadedAt: Date.now() });
      return { altSezon, attributes };
    } catch (error) {
      // Hata olursa hesap durmasın; boş tema meta verisiyle devam et.
      console.error(`❌ IDM tema özellikleri okunamadı (${themePid}): ${error.message}`);
      return { altSezon: null, attributes: {} };
    }
  }

  /**
   * Verilen benzersiz tema PID'leri için IDM attribute'larını sınırlı
   * eşzamanlılıkla (concurrency) paralel çeker.
   * @returns {Promise<Object>} pid -> { altSezon, attributes }
   */
  async loadThemeAttributes(pids, concurrency = 5) {
    const map = {};
    let cursor = 0;

    const worker = async () => {
      while (cursor < pids.length) {
        const pid = pids[cursor++];
        map[pid] = await this.fetchThemeAttributes(pid);
      }
    };

    const workerCount = Math.min(concurrency, pids.length) || 0;
    await Promise.all(Array.from({ length: workerCount }, worker));
    return map;
  }

  /**
   * Style'dan SupplierId=2 için StyleCostingSupplierId'yi bul
   */
  getTargetSupplierInfo(styleCosting) {
    if (!styleCosting) return { id: null };

    const suppliers = styleCosting.StyleCostSuppliers || styleCosting.STYLECOSTSUPPLIERS || [];

    const targetSupplier = suppliers.find(supplier => {
      const ss = supplier.StyleSupplier || supplier.STYLESUPPLIER;
      return ss && ss.SupplierId === 2;
    });

    return { id: targetSupplier ? targetSupplier.Id : null };
  }

  /**
   * Cost Elements'ten değerleri çıkar
   * @returns {Object} { RPSF: 5999, RMU: 4.95, ... }
   */
  extractCostElements(styleCosting, styleCostingSupplierId) {
    const costValues = {};

    if (!styleCosting) {
      return costValues;
    }

    // StyleCostElements case-insensitive
    const elements = styleCosting.StyleCostElements || styleCosting.STYLECOSTELEMENTS || [];

    elements.forEach(element => {
      const code = element.Code;
      
      // StyleCostingSupplierVals case-insensitive
      const supplierVals = element.StyleCostingSupplierVals || element.STYLECOSTINGSUPPLIERVALS || [];
      
      const supplierVal = supplierVals.find(
        sv => sv.StyleCostingSupplierId === styleCostingSupplierId
      );

      if (supplierVal) {
        costValues[code] = supplierVal.Value;
      } else {
        costValues[code] = null;
      }
    });

    return costValues;
  }

  /**
   * Extended Fields'tan değerleri çıkar
   * CheckBoxValue null değilse "true"/"false" string olarak yaz
   * Değilse NumberValue al
   * İkisi de null'sa null
   * @returns {Object} { Cost10: 55.0, SelectLocal: "false", MarkUp: 4.95, ... }
   */
  extractExtendedFields(styleExtendedFieldValues) {
    const extendedValues = {};

    // Case-insensitive
    const fields = styleExtendedFieldValues || [];

    if (!Array.isArray(fields)) {
      return extendedValues;
    }

    fields.forEach(field => {
      // StyleExtendedFields case-insensitive
      const extFields = field.StyleExtendedFields || field.STYLEEXTENDEDFIELDS;
      const name = extFields && extFields.Name ? extFields.Name : `Field_${field.ExtFldId}`;
      
      let value = null;
      
      // Öncelik: CheckBoxValue null değilse onu kullan
      if (field.CheckBoxValue !== null && field.CheckBoxValue !== undefined) {
        // Checkbox değerini string olarak yaz
        value = field.CheckBoxValue ? "true" : "false";
      } 
      // CheckBoxValue null ise NumberValue'ya bak
      else if (field.NumberValue !== null && field.NumberValue !== undefined && field.NumberValue !== '') {
        // NumberValue string ise parseFloat yap
        value = typeof field.NumberValue === 'string' ? parseFloat(field.NumberValue) : field.NumberValue;
      }
      // İkisi de null ise null kalsın
      else {
        value = null;
      }

      extendedValues[name] = value;
    });

    return extendedValues;
  }

  /**
   * Styles'ı colorway bazında unpivot et
   * Her satır = 1 Colorway
   * Kolonlar = Sabit bilgiler + Cost Elements + Extended Fields
   */
  async calculateCostingData() {
    try {
      console.log('🔧 Style costing hesaplaması başlatılıyor...');
      
      // Görünen isimleri ID'den (tr-tr) çöz — PLM generic lookup dili değişse de
      // çıktı tutarlı Türkçe kalır. Kolon adları (key) değişmez, sadece değerler.
      const lk = await plmLookupService.load();

      const results = [];
      let styleCount = 0;

      console.log(`📞 PLM'den style costing verileri sayfa sayfa çekiliyor (${STYLE_PAGE_SIZE} x ${STYLE_PAGES_IN_FLIGHT})...`);
      for (let page = 0, done = false; !done; page += STYLE_PAGES_IN_FLIGHT) {
        const pages = await Promise.all(Array.from({ length: STYLE_PAGES_IN_FLIGHT }, (_, i) =>
          this.fetchStyleCostingPage((page + i) * STYLE_PAGE_SIZE, STYLE_PAGE_SIZE)));

        for (const styles of pages) {
          styleCount += styles.length;
          if (styles.length < STYLE_PAGE_SIZE) done = true;

          // Bu sayfadaki benzersiz tema PID'leri (colorway.theme.Description = IDM PID);
          // IDM'den Alt_Sezon + tüm tema özellikleri (PID bazında cache'li).
          const themePids = new Set();
          styles.forEach(style => {
            (style.StyleColorways || []).forEach(cw => {
              if (!cw || EXCLUDED_THEME_IDS.has(cw.ThemeId)) return;
              const theme = cw.theme || cw.Theme;
              const pid = theme ? theme.Description : null;
              if (pid) themePids.add(pid);
            });
          });
          const themeAttrMap = await this.loadThemeAttributes([...themePids]);

            styles.forEach(style => {
              // StyleCosting var mı? (case-insensitive)
              const styleCosting = (style.STYLECOSTING && style.STYLECOSTING.length > 0) 
                ? style.STYLECOSTING[0] 
                : (style.StyleCosting && style.StyleCosting.length > 0)
                  ? style.StyleCosting[0]
                  : null;
        
              // SupplierId=2 için tedarikçi bilgilerini bul
              const supplierInfo = styleCosting ? this.getTargetSupplierInfo(styleCosting) : { id: null, name: null };
              const styleCostingSupplierId = supplierInfo.id;

              // Cost Elements'i çıkar
              const costElements = styleCosting && styleCostingSupplierId 
                ? this.extractCostElements(styleCosting, styleCostingSupplierId)
                : {};

              // Extended Fields'i çıkar (case-insensitive)
              const extendedFieldValues = style.StyleExtendedFieldValues || style.STYLEEXTENDEDFIELDVALUES || [];
              const extendedFields = this.extractExtendedFields(extendedFieldValues);

              // Her colorway için satır oluştur
              if (style.StyleColorways && Array.isArray(style.StyleColorways)) {
                style.StyleColorways.forEach(colorway => {
                  // 🚫 İptal temaları hariç tut
                  if (EXCLUDED_THEME_IDS.has(colorway.ThemeId)) return;

                  // Tema PID (theme.Description) → IDM'den çekilen Alt_Sezon + tüm özellikler
                  const themeObj = colorway.theme || colorway.Theme;
                  const themePid = themeObj ? themeObj.Description : null;
                  const themeAttr = (themePid && themeAttrMap[themePid])
                    ? themeAttrMap[themePid]
                    : { altSezon: null, attributes: {} };

                  const row = {
                    // Style bilgileri
                    opsiyonKodu: `${style.StyleCode}${colorway.Code}`,
                    styleId: style.StyleId,
                    styleCode: style.StyleCode,
                    numericValue1: style.NumericValue1, // PSF
                    styleQuantity: style.Quantity, // Style seviyesi planlanan adet
                    deliveryIdList: style.DeliveryIdList,
                    remark: style.Remark,
              
                    // Yeni alanlar (isimler ID'den tr-tr çözülüyor, fallback = PLM .Name)
                    season: plmLookupService.name(lk, 'sezon', (style.Season ? style.Season.Id : null) ?? style.SeasonId, style.Season ? style.Season.Name : null),
                    styleStatus: plmLookupService.name(lk, 'status', (style.StyleStatus ? style.StyleStatus.Id : null) ?? style.Status, style.StyleStatus ? style.StyleStatus.Name : null),
              
                    // Kategorik bilgiler
                    division: plmLookupService.name(lk, 'division', style.Division ? style.Division.Id : null, style.Division ? style.Division.Name : null),
                    marka: plmLookupService.name(lk, 'brand', style.Brand ? style.Brand.Id : null, style.Brand ? style.Brand.Name : null),
                    brandId: style.Brand ? style.Brand.Id : null,
                    urunGrubu: plmLookupService.name(lk, 'subCategory', style.SubCategory ? style.SubCategory.Id : null, style.SubCategory ? style.SubCategory.Name : null),
                    subCategoryId: style.SubCategory ? style.SubCategory.Id : null,
                    urunAltGrubu: plmLookupService.name(lk, 'subSubCategory', (style.ProductSubSubCategory || style.Productsubsubcategory) ? (style.ProductSubSubCategory || style.Productsubsubcategory).Id : null, (style.ProductSubSubCategory || style.Productsubsubcategory) ? (style.ProductSubSubCategory || style.Productsubsubcategory).Name : null),
                    subSubCategoryId: (style.ProductSubSubCategory || style.Productsubsubcategory) ? (style.ProductSubSubCategory || style.Productsubsubcategory).Id : null,
                    sam: (() => {
                      const boo = style.StyleBOO && style.StyleBOO[0];
                      const op  = boo && boo.StyleBOLOperation && boo.StyleBOLOperation[0];
                      return op ? op.Sam : null;
                    })(),
                    marketField3: style.MarketField3 ? style.MarketField3.Name : null,
                    marketField5: style.MarketField5 ? style.MarketField5.Name : null,
                    udf5: plmLookupService.name(lk, 'segment', style.UserDefinedField5 ? style.UserDefinedField5.Id : null, style.UserDefinedField5 ? style.UserDefinedField5.Name : null),
                    udf5Id: style.UserDefinedField5 ? style.UserDefinedField5.Id : null,
              
                    // Colorway bilgileri
                    colorwayId: colorway.StyleColorwayId,
                    colorwayCode: colorway.Code,
                    colorwayName: colorway.Name,
                    colorwayStatus: colorway.ColorwayStatus,
                    minimumQuantity: colorway.MinimumQuantity,
                    quantity: colorway.Quantity,
                    colorwayUserField1: plmLookupService.name(lk, 'fashionPyramid', colorway.ColorwayUserField1, COLORWAY_USER_FIELD1_MAP[colorway.ColorwayUserField1] || colorway.ColorwayUserField1), // Fashion Pyramid
                    colorwayUserField4: plmLookupService.name(lk, 'lifeStyleGrup', colorway.ColorwayUserDefinedField4 ? colorway.ColorwayUserDefinedField4.Id : null, colorway.ColorwayUserDefinedField4 ? colorway.ColorwayUserDefinedField4.Name : null),
                    colorwayUserField5: colorway.ColorwayUserField5, // Yeni alan
                    freeFieldOne: colorway.FreeFieldOne, // Cluster
                    freeFieldFive: colorway.FreeFieldFive,
                    freeFieldThree: colorway.FreeFieldThree, // Faz
                    cud4: plmLookupService.name(lk, 'lifeStyleGrup', colorway.ColorwayUserDefinedField4 ? colorway.ColorwayUserDefinedField4.Id : null, colorway.ColorwayUserDefinedField4 ? colorway.ColorwayUserDefinedField4.Name : null),
                    cud4Id: colorway.ColorwayUserDefinedField4 ? colorway.ColorwayUserDefinedField4.Id : null,
                    cud5: colorway.ColorwayUserDefinedField5 ? colorway.ColorwayUserDefinedField5.Name : null,
                    cud5Id: colorway.ColorwayUserDefinedField5 ? colorway.ColorwayUserDefinedField5.Id : null,
              
                    // Theme bilgileri (colorway seviyesinde - case-insensitive)
                    themeCode: (colorway.theme || colorway.Theme) ? (colorway.theme || colorway.Theme).Code : null,
                    themeName: (colorway.theme || colorway.Theme) ? (colorway.theme || colorway.Theme).Name : null,
                    themeDescription: (colorway.theme || colorway.Theme) ? (colorway.theme || colorway.Theme).Description : null,

                    // Tema meta verisi (IDM üzerinden — colorway seviyesinde)
                    altSezon: themeAttr.altSezon,
                    themeAttributes: themeAttr.attributes,
              
                    // Ana tedarikçi (Style seviyesinden)
                    supplierName: style.StyleSupplier ? style.StyleSupplier.Name : null,
                    // Costing bilgileri (SupplierId=2 hedef maliyet)
                    hasCostingData: styleCostingSupplierId ? true : false,
                    styleCostingSupplierId: styleCostingSupplierId,
              
                    // Cost Elements (dinamik kolonlar)
                    ...costElements,
              
                    // Extended Fields (dinamik kolonlar)
                    ...extendedFields
                  };

                  results.push(row);
                });
              }
            });
        }
      }
      console.log(`✅ PLM'den ${styleCount} style işlendi`);

      console.log(`✅ Toplam ${results.length} colorway satırı oluşturuldu`);
      console.log(`   - Costing verisi olan: ${results.filter(r => r.hasCostingData).length}`);
      console.log(`   - Costing verisi olmayan: ${results.filter(r => !r.hasCostingData).length}`);

      // Cost Element başlıklarını logla
      if (results.length > 0) {
        const sampleRow = results.find(r => r.hasCostingData);
        if (sampleRow) {
          const costCols = Object.keys(sampleRow).filter(k => 
            !['styleId', 'styleCode', 'numericValue1', 'quantity', 'deliveryIdList', 'remark',
              'marka', 'brandId', 'urunGrubu', 'subCategoryId', 'urunAltGrubu', 'subSubCategoryId',
              'marketField5', 'udf5', 'udf5Id', 'colorwayId', 'colorwayCode', 'colorwayName',
              'colorwayUserField1', 'freeFieldOne', 'freeFieldFive', 'cud4', 'cud4Id', 'cud5', 'cud5Id',
              'themeCode', 'themeName', 'themeDescription', 'hasCostingData', 'styleCostingSupplierId'
            ].includes(k)
          );
          console.log(`   - Toplam ${costCols.length} cost/extended field kolonu`);
          console.log(`   - Örnek kolonlar: ${costCols.slice(0, 10).join(', ')}`);
        }
      }

      return results;
      
    } catch (error) {
      console.error('❌ Costing hesaplama hatası:', error.message);
      throw error;
    }
  }

  /**
   * Özet bilgiler
   */
  async getSummary() {
    try {
      const data = await this.calculateCostingData();
      
      const summary = {
        totalColorways: data.length,
        withCostingData: data.filter(d => d.hasCostingData).length,
        withoutCostingData: data.filter(d => !d.hasCostingData).length,
        uniqueStyles: new Set(data.map(d => d.styleId)).size,
        brands: [...new Set(data.map(d => d.marka).filter(Boolean))],
        categories: [...new Set(data.map(d => d.urunGrubu).filter(Boolean))],
        
        // Cost element listesi
        costElements: [],
        extendedFields: []
      };

      // İlk costing verisi olan satırdan kolonları al
      const sampleRow = data.find(d => d.hasCostingData);
      if (sampleRow) {
        const allKeys = Object.keys(sampleRow);
        const staticFields = ['styleId', 'styleCode', 'numericValue1', 'quantity', 'deliveryIdList', 'remark',
          'season', 'styleStatus',
          'marka', 'brandId', 'urunGrubu', 'subCategoryId', 'urunAltGrubu', 'subSubCategoryId',
          'marketField5', 'udf5', 'udf5Id', 'colorwayId', 'colorwayCode', 'colorwayName', 'colorwayStatus', 'minimumQuantity',
          'colorwayUserField1', 'colorwayUserField4', 'colorwayUserField5', 'freeFieldOne', 'freeFieldFive', 'cud4', 'cud4Id', 'cud5', 'cud5Id',
          'themeCode', 'themeName', 'themeDescription', 'hasCostingData', 'styleCostingSupplierId'];
        
        const dynamicFields = allKeys.filter(k => !staticFields.includes(k));
        
        // Cost elements genellikle uppercase (RPSF, TCOST, FOB)
        // Extended fields ise CamelCase veya başka format (Cost10, Cur3, MarkUp)
        summary.costElements = dynamicFields.filter(f => f === f.toUpperCase());
        summary.extendedFields = dynamicFields.filter(f => f !== f.toUpperCase());
      }

      return summary;
      
    } catch (error) {
      console.error('❌ Summary hesaplama hatası:', error.message);
      throw error;
    }
  }
}

module.exports = new StyleCostingService();
