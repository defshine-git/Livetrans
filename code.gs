/**
 * code.gs - Google Apps Script Backend for Gemini Live Multilingual Transcriber
 * Version: 3.9.0 (Gemini Helium + API Cost/Cache Optimization + Live 120s Inactivity Resilience + Separate Multi-Summary Docs Export)
 * 
 * 主な機能:
 * 1. doPost(e): 翻訳ログ保存 (action: 'save' / 'saveToGoogleDoc') および 多言語バックアップ翻訳 (action: 'translate')
 * 2. 確定翻訳の一元管理: 確定した全発話・翻訳レコードを「ひとつのGoogleドキュメント」として確実に同期・保存
 * 3. 指定フォルダへの自動格納 (OUTPUT_FOLDER_ID: 15THrUI5WmO-aQIV7Nr5345jZEBOKDb8f)
 * 4. 専門用語データベース連携 (SPREADSHEET_ID: 1LaCapvqgu-qQUXuMyGNqiqvbSl5TjWhFt4EOllcvON0)
 * 5. 共有トークン認証 (SECRET_TOKEN)
 * 6. LanguageApp.translate による全言語自動判別バックアップ翻訳機能
 */

var DEFAULT_CONFIG = {
  SPREADSHEET_ID: '1LaCapvqgu-qQUXuMyGNqiqvbSl5TjWhFt4EOllcvON0', // Audit_Terminology_Database
  OUTPUT_FOLDER_ID: '15THrUI5WmO-aQIV7Nr5345jZEBOKDb8f',       // Audit_Transcripts Folder
  LIVE_TRANSCRIBE_MODEL: 'models/gemini-transcribe-live-1',
  TRANSLATE_MODEL: 'gemini-3.5-flash-lite'
};

function getScriptConfig() {
  var props = PropertiesService.getScriptProperties().getProperties();
  return {
    SECRET_TOKEN: props.SECRET_TOKEN || '',
    SPREADSHEET_ID: props.SPREADSHEET_ID || DEFAULT_CONFIG.SPREADSHEET_ID,
    OUTPUT_FOLDER_ID: props.OUTPUT_FOLDER_ID || DEFAULT_CONFIG.OUTPUT_FOLDER_ID,
    LIVE_TRANSCRIBE_MODEL: props.LIVE_TRANSCRIBE_MODEL || DEFAULT_CONFIG.LIVE_TRANSCRIBE_MODEL,
    TRANSLATE_MODEL: props.TRANSLATE_MODEL || DEFAULT_CONFIG.TRANSLATE_MODEL
  };
}

function detectScriptLangForFallback_(text) {
  if (!text) return '';
  if (/[\u3040-\u309f\u30a0-\u30ff]/.test(text)) return 'ja';
  var hasLatinWord = /[A-Za-z]{2,}/.test(text);
  // 英語とヒンディー語/ウルドゥー語/ベンガル語等の混在発話は空文字 ('') で LanguageApp の自動判別に委ねる
  if (hasLatinWord && /[\u0600-\u06ff\u0750-\u077f\u0900-\u09ff]/.test(text)) return '';
  if (/[\u0679\u0688\u0691\u06ba\u06be\u06d2\u06d3\u06d4]/.test(text)) return 'ur';
  if (/[\u0600-\u06ff\u0750-\u077f\ufb50-\ufdff\ufe70-\ufeff]/.test(text)) return ''; // auto-detect ur/ar/fa
  if (/[\u0980-\u09ff]/.test(text)) return 'bn';
  if (/[\u0900-\u097f]/.test(text)) return 'hi';
  if (/[\uac00-\ud7af]/.test(text)) return 'ko';
  if (/[\u0e00-\u0e7f]/.test(text)) return 'th';
  if (/[\u1000-\u109f]/.test(text)) return 'my';
  if (/[\u0400-\u04ff]/.test(text)) return 'ru';
  if (/[这们么个还进话说请谢现开关门问间时动车机东两没吗呢吧們嗎這沒]/.test(text)) return 'zh-CN';
  if (/[\u3400-\u4dbf\u4e00-\u9fff]/.test(text)) return 'ja';
  return '';
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return createJsonResponse({
        status: 'error',
        code: 'MISSING_PAYLOAD',
        message: 'リクエストボディが空です。'
      });
    }

    var payload;
    try {
      payload = JSON.parse(e.postData.contents);
    } catch (jsonErr) {
      return createJsonResponse({
        status: 'error',
        code: 'JSON_PARSE_ERROR',
        message: 'JSONパース失敗: ' + jsonErr.message
      });
    }

    var config = getScriptConfig();

    // 1. セキュリティトークン認証 (SECRET_TOKEN 設定時のみ検証)
    if (config.SECRET_TOKEN && config.SECRET_TOKEN.trim() !== '') {
      var clientToken = payload.token ? String(payload.token).trim() : '';
      if (clientToken !== config.SECRET_TOKEN.trim()) {
        return createJsonResponse({
          status: 'error',
          code: 'UNAUTHORIZED',
          message: 'GAS認証トークンが無効または未入力です。設定画面の「GAS 共有シークレットトークン」を確認してください。'
        });
      }
    }

    var action = payload.action || 'save';

    // 2. ドキュメント保存アクション (save または saveToGoogleDoc の両方に対応)
    if (action === 'save' || action === 'saveToGoogleDoc') {
      var result = handleSaveTranscript(payload, config);
      return createJsonResponse(result);
    }
    // 2.5. サマリー専用ドキュメント保存アクション (saveSummaries: 作成された全サマリーを独立Docsに出力)
    else if (action === 'saveSummaries') {
      var sumResult = handleSaveSummaries(payload, config);
      return createJsonResponse(sumResult);
    } 
    // 3. 多言語バックアップ翻訳API (LanguageApp)
    else if (action === 'translate') {
      var text = payload.text ? String(payload.text).trim() : '';
      if (!text) {
        return createJsonResponse({ status: 'error', message: '翻訳対象テキストが空です。' });
      }

      var rawSrc = (payload.srcLang || payload.sourceLang) ? String(payload.srcLang || payload.sourceLang).trim().toLowerCase() : '';
      var targetLang = payload.targetLang ? String(payload.targetLang).trim().toLowerCase() : '';
      if (targetLang === 'tl') targetLang = 'tl';
      if (targetLang === 'zh') targetLang = 'zh-CN';

      var detectedScriptLang = detectScriptLangForFallback_(text);
      var apiSrcLang = '';
      if (rawSrc && rawSrc !== 'auto' && rawSrc.indexOf('+') === -1) {
        apiSrcLang = (rawSrc === 'zh') ? 'zh-CN' : rawSrc;
      } else {
        apiSrcLang = detectedScriptLang; // 空文字の場合は LanguageApp 側の全言語自動判別を利用
      }

      if (!targetLang || targetLang === 'auto') {
        targetLang = (apiSrcLang === 'ja' || detectedScriptLang === 'ja') ? 'en' : 'ja';
      }

      try {
        var translated;
        try {
          translated = LanguageApp.translate(text, apiSrcLang, targetLang);
        } catch (primaryTransErr) {
          // 特定コード不一致時は自動言語判別 ('') で再試行
          translated = LanguageApp.translate(text, '', targetLang);
        }
        return createJsonResponse({
          status: 'success',
          translated: translated,
          speakerLang: rawSrc || detectedScriptLang || 'auto'
        });
      } catch (transErr) {
        return createJsonResponse({
          status: 'error',
          code: 'TRANSLATION_FAILED',
          message: 'LanguageApp翻訳エラー: ' + transErr.toString()
        });
      }
    } 
    // 4. 専門用語辞書取得
    else if (action === 'getGlossary') {
      var category = payload.category || 'Common';
      var glossary = getGlossaryTerms(category, config);
      return createJsonResponse({ status: 'success', category: category, terms: glossary });
    }
    // 5. 辞書キャッシュ更新
    else if (action === 'refreshGlossaryCache') {
      var cacheResult = refreshGlossaryCache();
      return createJsonResponse(cacheResult);
    }
    // 6. ヘルスチェック ping
    else if (action === 'ping') {
      return createJsonResponse({
        status: 'success',
        message: 'pong',
        outputFolderId: config.OUTPUT_FOLDER_ID,
        spreadsheetId: config.SPREADSHEET_ID,
        authRequired: !!(config.SECRET_TOKEN && config.SECRET_TOKEN.trim() !== ''),
        authPassed: true,
        version: '3.9.0',
        timestamp: new Date().toISOString()
      });
    } else {
      return createJsonResponse({
        status: 'error',
        code: 'UNKNOWN_ACTION',
        message: '未定義のアクションです: ' + action
      });
    }
  } catch (err) {
    return createJsonResponse({
      status: 'error',
      code: 'SERVER_EXCEPTION',
      message: 'GAS処理中に例外が発生しました: ' + err.toString()
    });
  }
}

function doGet(e) {
  var config = getScriptConfig();
  return createJsonResponse({
    status: 'ok',
    service: 'Multilingual Transcriber Backend',
    version: '3.9.0',
    outputFolderId: config.OUTPUT_FOLDER_ID,
    spreadsheetId: config.SPREADSHEET_ID,
    authEnabled: !!(config.SECRET_TOKEN && config.SECRET_TOKEN.trim() !== ''),
    timestamp: new Date().toISOString()
  });
}

/**
 * URLまたはID文字列から正規のGoogle Drive フォルダIDを抽出
 */
function extractFolderId(input) {
  if (!input) return '';
  var str = String(input).trim();
  var match = str.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (match && match[1]) {
    return match[1];
  }
  return str;
}

/**
 * URLまたはID文字列から正規のGoogle Docs IDを抽出
 */
function extractDocumentId(input) {
  if (!input) return '';
  var str = String(input).trim();
  var match = str.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
  if (match && match[1]) {
    return match[1];
  }
  return str;
}

/**
 * 確定翻訳レコード群を「ひとつのGoogleドキュメント」として保存・同期
 * saveMode: 'sync' (デフォルト: 全文同期・上書き更新) または 'append' (末尾追記)
 */
function handleSaveTranscript(payload, config) {
  var rawDocId = payload.documentId ? String(payload.documentId).trim() : '';
  var documentId = extractDocumentId(rawDocId);
  var saveMode = payload.saveMode || 'sync'; // デフォルトはひとつのドキュメントとして完全同期

  // 可変フォルダIDの取得: クライアント指定 > 設定 > デフォルト
  var rawFolderId = payload.folderId || payload.outputFolderId || '';
  var folderId = extractFolderId(rawFolderId) || config.OUTPUT_FOLDER_ID;

  var category = payload.category || 'Common';
  var titlePrefix = (category === 'Common' || category === 'Casual') ? 'Meeting_Transcript_' : 'Audit_Transcript_';
  var defaultTitle = titlePrefix + Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMdd_HHmm');
  var title = (payload.title && String(payload.title).trim() !== '') ? String(payload.title).trim() : defaultTitle;
  
  var records = Array.isArray(payload.records) ? payload.records : (Array.isArray(payload.transcriptList) ? payload.transcriptList : []);
  var modelName = payload.model || config.LIVE_TRANSCRIBE_MODEL;
  var direction = payload.direction || 'auto';
  var partnerLang = payload.partnerLang ? String(payload.partnerLang).toUpperCase() : 'EN';
  var recognitionProfile = payload.recognitionProfile || 'ja-en-hi-ur';

  if (records.length === 0) {
    return {
      status: 'error',
      code: 'NO_RECORDS',
      message: '保存対象の確定翻訳レコードがありません。'
    };
  }

  var doc;
  var isNew = false;

  if (documentId !== '') {
    try {
      doc = DocumentApp.openById(documentId);
    } catch (openErr) {
      return {
        status: 'error',
        code: 'DOC_NOT_FOUND',
        message: '指定されたGoogleドキュメント (ID: ' + documentId + ') を開けませんでした。IDが正しいか確認してください。(' + openErr.message + ')'
      };
    }
  } else {
    try {
      doc = DocumentApp.create(title);
      isNew = true;
    } catch (createErr) {
      throw new Error('新規Googleドキュメントの作成に失敗しました: ' + createErr.message);
    }
  }

  var body = doc.getBody();

  // ページレイアウト設定 (A4縦、余白40pt)
  body.setPageWidth(595.27);
  body.setPageHeight(841.88);
  body.setMarginLeft(40);
  body.setMarginRight(40);
  body.setMarginTop(40);
  body.setMarginBottom(40);

  var dirMap = {
    'auto': '自動双方向 (日⇄' + partnerLang + ' / 多言語➔日)',
    'all-to-ja': '全言語 ➔ 日本語 (集約)',
    'all-to-partner': '全言語 ➔ ' + partnerLang + ' (集約)',
    'ja-to-partner': '日本語 ➔ ' + partnerLang,
    'ja-to-en': '日本語 ➔ 英語',
    'en-to-ja': '英語 ➔ 日本語',
    'ja-to-ja-polish': '日本語 ➔ 日本語（清書）',
    'bn-to-ja': 'ベンガル語 ➔ 日本語',
    'hi-to-ja': 'ヒンディー語 ➔ 日本語',
    'ur-to-ja': 'ウルドゥー語 ➔ 日本語'
  };
  var dirKey = String(direction || 'auto').toLowerCase();
  var dirLabel = dirMap[dirKey] || '自動双方向 (多言語対応)';

  if (isNew || saveMode === 'sync') {
    // 【ひとつのGoogleドキュメント同期保存】: 既存内容をクリアし、最新の確定翻訳全件で完全同期
    if (!isNew) {
      body.clear();
      // タイトルが明示指定されていればファイル名も更新
      if (payload.title && String(payload.title).trim() !== '') {
        try { doc.setName(title); } catch (e) {}
      }
    }

    // body.clear() された直後は1つの空段落が存在するため、先頭段落を再利用してタイトルを設定
    var paragraphs = body.getParagraphs();
    var titleP = (paragraphs && paragraphs.length > 0) ? paragraphs[0] : body.appendParagraph('');
    titleP.setText(doc.getName() || title);
    titleP.setHeading(DocumentApp.ParagraphHeading.HEADING1);
    titleP.setForegroundColor('#1b365d');

    var timeLabel = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss') + ' (JST)';
    var metaStr = '■ 最終更新: ' + timeLabel + '  |  確定発話数: ' + records.length + '件  |  分野: ' + category + '  |  認識: ' + recognitionProfile + '  |  翻訳設定: ' + dirLabel;
    var metaP = body.appendParagraph(metaStr);
    metaP.setForegroundColor('#57606a');
    metaP.setFontSize(9.5);
    body.appendHorizontalRule();
  } else {
    // 従来の追記モード (append) が明示指定された場合
    body.appendHorizontalRule();
    var sepStr = '追記セッション: ' + Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss') + ' (JST) [分野: ' + category + ' / 追加: ' + records.length + '件]';
    var sepP = body.appendParagraph(sepStr);
    sepP.setHeading(DocumentApp.ParagraphHeading.HEADING3);
    sepP.setForegroundColor('#57606a');
  }

  // 確定翻訳レコードの書き込み
  records.forEach(function(item, index) {
    var timeStr = item.timestamp || item.time || Utilities.formatDate(new Date(), 'Asia/Tokyo', 'HH:mm:ss');
    var speakerLabel = item.speaker || '発話';
    var langBadge = (item.speakerLang || item.detectedLanguage || 'AUTO').toUpperCase();

    var headP = body.appendParagraph('[' + timeStr + ']  【' + speakerLabel + ' (' + langBadge + ')】');
    headP.setHeading(DocumentApp.ParagraphHeading.HEADING4);
    headP.setForegroundColor('#1b365d');
    headP.setSpacingBefore(8);
    headP.setSpacingAfter(2);

    var origText = item.original || item.originalText || '(なし)';
    var origP = body.appendParagraph('原文: ' + origText);
    origP.setForegroundColor('#2c3e50');
    origP.setSpacingBefore(0);
    origP.setSpacingAfter(2);
    origP.setIndentLeft(16);

    var transText = item.translated || item.translatedText || '(なし)';
    var transP = body.appendParagraph('訳文: ' + transText);
    transP.setForegroundColor('#27ae60');
    transP.setBold(true);
    transP.setSpacingBefore(0);
    transP.setSpacingAfter(6);
    transP.setIndentLeft(16);

    if (index < records.length - 1) {
      body.appendHorizontalRule();
    }
  });

  doc.saveAndClose();

  // 指定フォルダへの移動 (新規作成時のみ、可変フォルダID対応)
  var targetFolderName = 'マイドライブ';
  var targetFolderUrl = '';
  if (isNew && folderId && folderId.trim() !== '') {
    try {
      var folder = DriveApp.getFolderById(folderId.trim());
      var file = DriveApp.getFileById(doc.getId());
      file.moveTo(folder);
      targetFolderName = folder.getName();
      targetFolderUrl = folder.getUrl();
    } catch (folderErr) {
      console.warn('指定フォルダ (' + folderId + ') へのファイル移動失敗: ' + folderErr.message);
    }
  } else if (!isNew) {
    try {
      var existingFile = DriveApp.getFileById(doc.getId());
      var parents = existingFile.getParents();
      if (parents.hasNext()) {
        var parentFolder = parents.next();
        targetFolderName = parentFolder.getName();
        targetFolderUrl = parentFolder.getUrl();
      }
    } catch (e) {}
  }

  return {
    status: 'success',
    isNew: isNew,
    saveMode: saveMode,
    documentId: doc.getId(),
    documentUrl: doc.getUrl(),
    documentTitle: doc.getName(),
    folderId: folderId,
    folderName: targetFolderName,
    folderUrl: targetFolderUrl,
    savedCount: records.length,
    summarySaved: false,
    timestamp: new Date().toISOString()
  };
}

/**
 * 作成された全てのサマリーを文字起こしとは別のGoogleドキュメントとして保存・同期する
 */
function handleSaveSummaries(payload, config) {
  var rawDocId = payload.documentId ? String(payload.documentId).trim() : '';
  var documentId = extractDocumentId(rawDocId);
  var saveMode = payload.saveMode || 'sync';

  var rawFolderId = payload.folderId || payload.outputFolderId || '';
  var folderId = extractFolderId(rawFolderId) || config.OUTPUT_FOLDER_ID;

  var category = payload.category || 'Common';
  var titlePrefix = (category === 'Common' || category === 'Casual') ? 'Meeting_Summaries_' : 'Audit_Summaries_';
  var defaultTitle = titlePrefix + Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMdd_HHmm');
  var title = (payload.title && String(payload.title).trim() !== '') ? String(payload.title).trim() : defaultTitle;

  var summaries = Array.isArray(payload.summaries) ? payload.summaries : [];
  if (summaries.length === 0) {
    return {
      status: 'error',
      code: 'NO_SUMMARIES',
      message: '保存対象のサマリーがありません。'
    };
  }

  var doc;
  var isNew = false;

  if (documentId !== '') {
    try {
      doc = DocumentApp.openById(documentId);
    } catch (openErr) {
      return {
        status: 'error',
        code: 'DOC_NOT_FOUND',
        message: '指定されたサマリーGoogleドキュメント (ID: ' + documentId + ') を開けませんでした。(' + openErr.message + ')'
      };
    }
  } else {
    try {
      doc = DocumentApp.create(title);
      isNew = true;
    } catch (createErr) {
      throw new Error('新規サマリーGoogleドキュメントの作成に失敗しました: ' + createErr.message);
    }
  }

  var body = doc.getBody();
  body.setPageWidth(595.27);
  body.setPageHeight(841.88);
  body.setMarginLeft(40);
  body.setMarginRight(40);
  body.setMarginTop(40);
  body.setMarginBottom(40);

  if (isNew || saveMode === 'sync') {
    if (!isNew) {
      body.clear();
      if (payload.title && String(payload.title).trim() !== '') {
        try { doc.setName(title); } catch (e) {}
      }
    }

    var paragraphs = body.getParagraphs();
    var titleP = (paragraphs && paragraphs.length > 0) ? paragraphs[0] : body.appendParagraph('');
    titleP.setText(doc.getName() || title);
    titleP.setHeading(DocumentApp.ParagraphHeading.HEADING1);
    titleP.setForegroundColor('#1b365d');

    var timeLabel = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss') + ' (JST)';
    var topMetaStr = '■ 最終更新: ' + timeLabel + '  |  収録サマリー数: 全' + summaries.length + '件（作成順）  |  分野: ' + category;
    var topMetaP = body.appendParagraph(topMetaStr);
    topMetaP.setForegroundColor('#57606a');
    topMetaP.setFontSize(9.5);
    body.appendHorizontalRule();
  }

  for (var i = 0; i < summaries.length; i++) {
    var item = summaries[i] || {};
    var seqNum = i + 1;
    var modeLabel = item.modeLabel || (item.mode === 'minutes' ? '議事録用' : '進行中チェック');
    var modeDetail = modeLabel + (item.templateName ? '（' + item.templateName + '）' : '');
    var createdLabel = item.generatedDateTime || item.generatedAt || '-';
    var rangeLabel = item.rangeLabel || '-';
    var timeSpan = item.timeSpan || '-';
    var recRangePart = item.recordTimeRange ? '（発話時刻: ' + item.recordTimeRange + '）' : '';
    var countPart = (typeof item.count === 'number' ? item.count + '件' : '-') + (item.hasPending ? '＋発話中1件' : '');
    var modelPart = item.model ? (item.model + (item.thinkingLevel ? ' [' + item.thinkingLevel + ']' : '')) : '';

    var sumHeadP = body.appendParagraph(
      '📝 サマリー #' + seqNum + ' ［' + modeLabel + '］（作成: ' + createdLabel + ' / 対象: ' + rangeLabel + '）'
    );
    sumHeadP.setHeading(DocumentApp.ParagraphHeading.HEADING2);
    sumHeadP.setForegroundColor('#1b365d');
    sumHeadP.setSpacingBefore(8);
    sumHeadP.setSpacingAfter(2);

    var metaP1 = body.appendParagraph(
      '■ 作成日時: ' + createdLabel + '  |  サマリー種別: ' + modeDetail + (modelPart ? '  |  モデル: ' + modelPart : '')
    );
    metaP1.setForegroundColor('#57606a');
    metaP1.setFontSize(9.5);
    metaP1.setIndentLeft(8);
    metaP1.setSpacingBefore(0);
    metaP1.setSpacingAfter(1);

    var metaP2 = body.appendParagraph(
      '■ 対象文字起こし範囲: ' + rangeLabel + '  |  対象時間帯: ' + timeSpan + recRangePart + '  |  対象発話数: ' + countPart
    );
    metaP2.setForegroundColor('#57606a');
    metaP2.setFontSize(9.5);
    metaP2.setIndentLeft(8);
    metaP2.setSpacingBefore(0);
    metaP2.setSpacingAfter(6);

    appendMarkdownBodyToDoc_(body, item.markdown || '');

    if (i < summaries.length - 1) {
      body.appendHorizontalRule();
    }
  }

  doc.saveAndClose();

  var targetFolderName = 'マイドライブ';
  var targetFolderUrl = '';
  if (isNew && folderId && folderId.trim() !== '') {
    try {
      var folder = DriveApp.getFolderById(folderId.trim());
      var file = DriveApp.getFileById(doc.getId());
      file.moveTo(folder);
      targetFolderName = folder.getName();
      targetFolderUrl = folder.getUrl();
    } catch (folderErr) {
      console.warn('指定フォルダ (' + folderId + ') へのサマリーファイル移動失敗: ' + folderErr.message);
    }
  } else if (!isNew) {
    try {
      var existingFile = DriveApp.getFileById(doc.getId());
      var parents = existingFile.getParents();
      if (parents.hasNext()) {
        var parentFolder = parents.next();
        targetFolderName = parentFolder.getName();
        targetFolderUrl = parentFolder.getUrl();
      }
    } catch (e) {}
  }

  return {
    status: 'success',
    isNew: isNew,
    saveMode: saveMode,
    documentId: doc.getId(),
    documentUrl: doc.getUrl(),
    documentTitle: doc.getName(),
    folderId: folderId,
    folderName: targetFolderName,
    folderUrl: targetFolderUrl,
    savedSummaryCount: summaries.length,
    timestamp: new Date().toISOString()
  };
}

/**
 * Markdown形式のサマリー本文をGoogleドキュメントの見出し・リスト・段落として出力する
 */
function appendMarkdownBodyToDoc_(body, markdownText) {
  var lines = String(markdownText || '').split(/\r?\n/);
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line || /^---+$/.test(line)) continue;
    var cleanInline = line.replace(/\*\*(.+?)\*\*/g, '$1');

    if (/^(?:#{1,6}\s+|#{2,6}\S)/.test(cleanInline)) {
      var headText = cleanInline.replace(/^#{1,6}\s*/, '').trim();
      if (!headText) continue;
      var subHead = body.appendParagraph(headText);
      subHead.setHeading(DocumentApp.ParagraphHeading.HEADING4);
      subHead.setForegroundColor('#1b365d');
      subHead.setSpacingBefore(6);
      subHead.setSpacingAfter(2);
    } else if (/^\d+[.)]\s+/.test(cleanInline)) {
      var numText = cleanInline.replace(/^\d+[.)]\s+/, '').trim();
      if (!numText) continue;
      var numItem = body.appendListItem(numText);
      if (DocumentApp.GlyphType && DocumentApp.GlyphType.NUMBER) {
        numItem.setGlyphType(DocumentApp.GlyphType.NUMBER);
      }
      numItem.setForegroundColor('#2c3e50');
    } else if (/^[-*•・]\s+/.test(cleanInline)) {
      var itemText = cleanInline.replace(/^[-*•・]\s+/, '').trim();
      if (!itemText) continue;
      var listItem = body.appendListItem(itemText);
      if (DocumentApp.GlyphType && DocumentApp.GlyphType.BULLET) {
        listItem.setGlyphType(DocumentApp.GlyphType.BULLET);
      }
      listItem.setForegroundColor('#2c3e50');
    } else {
      var p = body.appendParagraph(cleanInline);
      p.setForegroundColor('#2c3e50');
      p.setSpacingBefore(0);
      p.setSpacingAfter(3);
    }
  }
}

/**
 * 専門用語スプレッドシートからの用語取得
 */
function getGlossaryTerms(category, config) {
  category = category || 'Common';
  var terms = [];
  try {
    var ss = SpreadsheetApp.openById(config.SPREADSHEET_ID);
    var targetSheet = ss.getSheetByName(category);
    if (targetSheet) readSheetTerms_(targetSheet, terms);
    if (category !== 'Common') {
      var commonSheet = ss.getSheetByName('Common');
      if (commonSheet) readSheetTerms_(commonSheet, terms);
    }
  } catch (err) {
    console.warn('Glossary取得エラー: ' + err.message);
  }
  return terms;
}

function readSheetTerms_(sheet, termsList) {
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return;
  var values = sheet.getRange(2, 1, lastRow - 1, 4).getDisplayValues();
  var existing = Object.create(null);
  termsList.forEach(function(t) { existing[String(t.source || '').toLowerCase()] = true; });
  values.forEach(function(row) {
    var source = String(row[0] || '').trim();
    var key = source.toLowerCase();
    if (!source || existing[key]) return;
    termsList.push({
      source: source,
      aliases: String(row[1] || '').trim(),
      target: String(row[2] || '').trim() || source,
      notes: String(row[3] || '').trim()
    });
    existing[key] = true;
  });
}

function refreshGlossaryCache() {
  var cache = CacheService.getScriptCache();
  ['Common', 'Casual', 'HKC', 'EU-SRR', 'HSE', 'IHM'].forEach(function(c) {
    cache.remove('GLOSSARY_V3_' + c);
  });
  return { success: true, message: '用語集キャッシュをリフレッシュしました。' };
}

function createJsonResponse(data) {
  return ContentService.createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

