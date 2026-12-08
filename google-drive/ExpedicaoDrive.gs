/**
 * Versatile PDV — Expedição: grava fotos e vídeos dos envios no SEU Google Drive.
 *
 * Como funciona:
 *  - O PDV pede uma autorização (15 min) ao Supabase, só para quem está logado no PDV.
 *  - Este programa confere a autorização no Supabase antes de gravar qualquer coisa.
 *  - Os arquivos vão em pedaços, na QUALIDADE ORIGINAL, direto para o Drive.
 *  - Pastas: Versatile PDV – Envios / ano / mês / "dd-mm · Venda · Cliente · código"
 *  - Este programa não guarda senha nem chave nenhuma.
 */
var MIDIA_URL = 'https://gdlluupqfvnzfocgzqmf.supabase.co/functions/v1/midia';
var UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3/files';

function doGet() {
  return resposta({ ok: true, app: 'Versatile PDV — Expedição', pronto: true });
}

function doPost(e) {
  try {
    var b = JSON.parse(e.postData.contents || '{}');
    if (b.acao === 'iniciar') return resposta(iniciar(b));
    if (b.acao === 'pedaco') return resposta(pedaco(b));
    return resposta({ ok: false, erro: 'ação inválida' });
  } catch (err) {
    return resposta({ ok: false, erro: String(err && err.message || err).slice(0, 300) });
  }
}

function resposta(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// confere a autorização no Supabase (guarda por 10 min para não perguntar a cada pedaço)
function validar(ticket) {
  if (!/^[a-f0-9]{48}$/.test(String(ticket || ''))) throw new Error('autorização inválida');
  var cache = CacheService.getScriptCache();
  var guardado = cache.get('tk_' + ticket);
  if (guardado) return JSON.parse(guardado);
  var r = UrlFetchApp.fetch(MIDIA_URL, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    payload: JSON.stringify({ acao: 'validar', ticket: ticket })
  });
  var d = JSON.parse(r.getContentText() || '{}');
  if (r.getResponseCode() !== 200 || !d.ok) throw new Error(d.erro || 'autorização recusada');
  cache.put('tk_' + ticket, JSON.stringify(d), 600);
  return d;
}

function pasta(caminho) {
  var atual = DriveApp.getRootFolder();
  for (var i = 0; i < caminho.length; i++) {
    var nome = String(caminho[i]);
    var it = atual.getFoldersByName(nome);
    atual = it.hasNext() ? it.next() : atual.createFolder(nome);
  }
  return atual;
}

function iniciar(b) {
  var t = validar(b.ticket);
  var p = pasta(t.caminho);
  if (!p.getFilesByName('registro.txt').hasNext()) p.createFile('registro.txt', t.info, MimeType.PLAIN_TEXT);
  var nome = String(b.nome || 'arquivo').replace(/[\\/:*?"<>|]/g, ' ').slice(0, 120);
  var r = UrlFetchApp.fetch(UPLOAD_BASE + '?uploadType=resumable&fields=id', {
    method: 'post', contentType: 'application/json; charset=UTF-8', muteHttpExceptions: true,
    headers: {
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
      'X-Upload-Content-Type': String(b.mime || 'application/octet-stream'),
      'X-Upload-Content-Length': String(Number(b.tamanho) || 0)
    },
    payload: JSON.stringify({ name: nome, parents: [p.getId()] })
  });
  var h = r.getHeaders();
  var url = h.Location || h.location;
  if (r.getResponseCode() !== 200 || !url) throw new Error('Drive recusou iniciar o envio (' + r.getResponseCode() + ')');
  return { ok: true, upload_url: url, pasta_id: p.getId() };
}

function pedaco(b) {
  validar(b.ticket);
  var url = String(b.upload_url || '');
  if (url.indexOf(UPLOAD_BASE) !== 0) throw new Error('endereço de envio inválido');
  var bytes = Utilities.base64Decode(String(b.dados || ''));
  var r = UrlFetchApp.fetch(url, {
    method: 'put', contentType: 'application/octet-stream', muteHttpExceptions: true,
    headers: { 'Content-Range': 'bytes ' + Number(b.inicio) + '-' + Number(b.fim) + '/' + Number(b.total) },
    payload: bytes
  });
  var c = r.getResponseCode();
  if (c === 308) return { ok: true, continuar: true };
  if (c === 200 || c === 201) return { ok: true, file_id: JSON.parse(r.getContentText()).id };
  throw new Error('Drive recusou o pedaço (' + c + '): ' + r.getContentText().slice(0, 150));
}

// Rode esta função UMA vez pelo editor para autorizar o acesso ao Drive.
function autorizar() {
  var p = pasta(['Versatile PDV – Envios']);
  Logger.log('Pronto! Pasta: ' + p.getUrl());
}
