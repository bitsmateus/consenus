/**
 * Assinatura eletrônica pela ZapSign (troca da D4Sign, 11/2026), contra o
 * banco de verdade. A API da ZapSign é simulada: todo documento criado lá é
 * cobrado e a câmara não tem conta de testes.
 *
 * O que se prova aqui:
 *  - o envio cria UM documento na ZapSign, com a âncora da linha de cada um,
 *    e grava a operação como ZAPSIGN;
 *  - o webhook nunca confia no corpo: o estado vem da consulta à API;
 *  - avisos repetidos (um por signatário, mais reenvios) não duplicam nada;
 *  - assinado por todos, o PDF é arquivado como DOCUMENTO_ASSINADO;
 *  - a retificação cancela o envio pendente na plataforma certa.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Papel, TipoPessoa } from "@prisma/client";

const MARCA = `z${process.pid}${Date.now()}`.slice(-12);

let sessao: { id: string; papel: Papel; subPapelOperador: null } | null = null;

vi.mock("@/auth", () => ({ auth: vi.fn(async () => (sessao ? { user: sessao } : null)) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Map()) }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
/** PDF de verdade, com tantas páginas, para o PDF único poder juntar */
async function pdfDePaginas(paginas: number): Promise<Buffer> {
  const { PDFDocument } = await import("pdf-lib");
  const pdf = await PDFDocument.create();
  for (let i = 0; i < paginas; i++) pdf.addPage();
  return Buffer.from(await pdf.save());
}

vi.mock("@/lib/pdf", () => ({ gerarPdf: vi.fn(async () => pdfDePaginas(1)) }));

/** o bucket simulado: o que foi enviado volta no download; o resto é a ata (1 página) */
const bucket = vi.hoisted(() => new Map<string, Buffer>());
vi.mock("@/lib/storage", () => ({
  montarChave: vi.fn((atoId: string, pasta: string, nome: string) => `atos/${atoId}/${pasta}/${nome}`),
  baixarArquivo: vi.fn(async (chave: string) => bucket.get(chave) ?? (await pdfDePaginas(1))),
  calcularHash: vi.fn(() => "hash-de-teste"),
  enviarArquivo: vi.fn(async (p: { chave: string; conteudo: Buffer }) => {
    bucket.set(p.chave, p.conteudo);
    return { chave: p.chave, hashSha256: "hash-assinado", tamanhoBytes: p.conteudo.length };
  }),
}));

const { db } = await import("@/lib/db");
const { gerarAta, retificarAta } = await import("@/acoes/fluxo");
const { enviarParaAssinatura, reenviarPelaZapSign, gerarComprovantesDaAssinaturaDoDocumento } =
  await import("@/acoes/assinaturas");
const { POST: webhookZapSign } = await import("@/app/api/webhooks/zapsign/[token]/route");

// ------------------------------------------------------- ZapSign simulada

type Chamada = { url: string; metodo: string; corpo: unknown; autorizacao: string | null };
let chamadas: Chamada[] = [];
/** estado do documento "lá na ZapSign", por token */
const naZapSign = new Map<string, { status: string; signers: { name: string; email: string; status: string }[] }>();
let proximoToken = 0;
/** o que o validador da ZapSign responde, e se o histórico está disponível */
let respostaDoValidador: Record<string, unknown> = {
  isValid: true,
  message: "Document signed correctly (CN=ZAPSIGN)",
  authority: "AC Certisign Multipla G7",
  signingDate: "12/16/2026 14:00:00",
  commonName: "ZAPSIGN PROCESSAMENTO DE DADOS LTDA",
};
let historicoDisponivel = true;

function respostaJson(dados: unknown, status = 200) {
  return new Response(JSON.stringify(dados), { status, headers: { "Content-Type": "application/json" } });
}

const fetchSimulado = vi.fn(async (entrada: string | URL | Request, init?: RequestInit) => {
  const url = String(entrada);
  const metodo = init?.method ?? "GET";
  const cabecalhos = new Headers(init?.headers);
  const corpo =
    init?.body && typeof init.body === "string" ? JSON.parse(init.body) : (init?.body ?? null);
  chamadas.push({ url, metodo, corpo, autorizacao: cabecalhos.get("authorization") });

  if (url.includes("d4sign.com.br")) {
    // D4Sign simulada: só o cancelamento é usado aqui
    return url.includes("/cancel") ? respostaJson({ message: "ok" }) : respostaJson({}, 500);
  }
  if (url.startsWith("https://arquivos.zapsign.test/")) {
    return new Response(new Uint8Array(await pdfDePaginas(2)), { status: 200 });
  }
  const caminho = url.replace("https://api.zapsign.com.br/api/v1", "");

  if (caminho.startsWith("/docs/signer-log/") && metodo === "GET") {
    if (!historicoDisponivel) return respostaJson({ detail: "instável" }, 503);
    return new Response(new Uint8Array(await pdfDePaginas(1)), {
      status: 200,
      headers: { "Content-Type": "application/pdf" },
    });
  }
  if (caminho === "/validate-pdf-signature" && metodo === "POST") {
    // o PDF vai como arquivo, no campo "file"
    if (!(corpo instanceof FormData) || !corpo.get("file")) {
      return respostaJson({ error: "Nenhum arquivo foi enviado." }, 400);
    }
    return respostaJson(respostaDoValidador, respostaDoValidador.isValid ? 200 : 400);
  }

  if (caminho === "/docs/" && metodo === "POST") {
    const token = `zs-${MARCA}-${++proximoToken}`;
    const signers = (corpo.signers as { name: string; email: string }[]).map((s) => ({
      name: s.name,
      email: s.email,
      status: "new",
    }));
    naZapSign.set(token, { status: "pending", signers });
    return respostaJson({ token, status: "pending", signers });
  }
  const detalhe = caminho.match(/^\/docs\/([^/]+)\/$/);
  if (detalhe && metodo === "GET") {
    const doc = naZapSign.get(decodeURIComponent(detalhe[1]!));
    if (!doc) return respostaJson({ detail: "não encontrado" }, 404);
    return respostaJson({
      token: detalhe[1],
      status: doc.status,
      signers: doc.signers,
      signed_file: doc.status === "signed" ? "https://arquivos.zapsign.test/assinado.pdf" : null,
    });
  }
  if (caminho === "/refuse/" && metodo === "POST") {
    const doc = naZapSign.get(corpo.doc_token);
    if (doc) doc.status = "refused";
    return respostaJson({ message: "ok" });
  }
  return respostaJson({ detail: `rota inesperada ${metodo} ${caminho}` }, 500);
});

const AMBIENTE = {
  ASSINATURA_PROVEDOR: "zapsign",
  ZAPSIGN_API_TOKEN: "token-de-teste",
  ZAPSIGN_WEBHOOK_TOKEN: "segredo-do-webhook",
  AUTH_URL: "https://app.consensus.test",
};
const anterior: Record<string, string | undefined> = {};

// --------------------------------------------------------------- dados

const criados = { atos: [] as string[], pessoas: [] as string[], usuarios: [] as string[] };
let adminId: string;
const pessoas: Record<string, string> = {};
let contador = 0;

async function pessoa(nome: string, documento: string, email: string) {
  const p = await db.pessoa.create({
    data: { tipo: TipoPessoa.FISICA, nome: `${nome} ${MARCA}`, documento, email },
  });
  criados.pessoas.push(p.id);
  return p.id;
}

function formulario(campos: Record<string, string>) {
  const dados = new FormData();
  for (const [chave, valor] of Object.entries(campos)) dados.append(chave, valor);
  return dados;
}

async function comAtaLavrada() {
  contador++;
  const ato = await db.ato.create({
    data: {
      numero: `2094.${String(contador).padStart(4, "0")}`,
      criadoPorId: adminId,
      status: "SESSAO_REALIZADA",
      desfecho: "ENCERRAMENTO_SEM_COMPOSICAO",
      dataConfirmada: new Date("2026-11-10T12:00:00Z"),
      horaInicio: new Date("2026-11-10T12:00:00Z"),
      horaEncerramento: new Date("2026-11-10T12:30:00Z"),
      partes: {
        create: [
          { pessoaId: pessoas.solicitante!, papel: "SOLICITANTE", compareceu: true },
          { pessoaId: pessoas.convidado!, papel: "CONVIDADO", compareceu: false },
          { pessoaId: pessoas.conciliador!, papel: "CONCILIADOR", compareceu: true },
        ],
      },
    },
  });
  criados.atos.push(ato.id);
  expect(await gerarAta({}, formulario({ atoId: ato.id }))).toEqual({ aviso: "Ata lavrada." });
  const ata = await db.documento.findFirstOrThrow({ where: { atoId: ato.id, tipo: "ATA" } });
  return { ato, ata };
}

async function enviada() {
  const { ato, ata } = await comAtaLavrada();
  const resposta = await enviarParaAssinatura({}, formulario({ documentoId: ata.id }));
  expect(resposta.erro).toBeUndefined();
  const operacao = await db.operacaoAssinatura.findUniqueOrThrow({ where: { documentoId: ata.id } });
  return { ato, ata, operacao };
}

function aviso(token: string, corpo: unknown) {
  return webhookZapSign(
    new Request(`https://app.consensus.test/api/webhooks/zapsign/${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(corpo),
    }),
    { params: Promise.resolve({ token }) }
  );
}

function assinar(tokenDoDocumento: string, email: string) {
  const doc = naZapSign.get(tokenDoDocumento)!;
  for (const s of doc.signers) if (s.email === email) s.status = "signed";
  if (doc.signers.every((s) => s.status === "signed")) doc.status = "signed";
}

beforeAll(async () => {
  for (const [chave, valor] of Object.entries(AMBIENTE)) {
    anterior[chave] = process.env[chave];
    process.env[chave] = valor;
  }
  vi.stubGlobal("fetch", fetchSimulado);

  const admin = await db.usuario.create({
    data: { nome: `Adm ${MARCA}`, email: `adm.${MARCA}@exemplo.test`, senhaHash: "x", papel: Papel.ADMIN },
  });
  adminId = admin.id;
  criados.usuarios.push(admin.id);
  sessao = { id: adminId, papel: Papel.ADMIN, subPapelOperador: null };
  pessoas.solicitante = await pessoa("Solicitante", `${MARCA}01`, `sol.${MARCA}@exemplo.test`);
  pessoas.convidado = await pessoa("Convidado", `${MARCA}02`, `conv.${MARCA}@exemplo.test`);
  pessoas.conciliador = await pessoa("Conciliador", `${MARCA}03`, `conc.${MARCA}@exemplo.test`);
  await db.pessoa.update({ where: { id: pessoas.conciliador }, data: { registroConciliador: "CONC-0001" } });
});

beforeEach(() => {
  chamadas = [];
  historicoDisponivel = true;
  respostaDoValidador = {
    isValid: true,
    message: "Document signed correctly (CN=ZAPSIGN)",
    authority: "AC Certisign Multipla G7",
    signingDate: "12/16/2026 14:00:00",
    commonName: "ZAPSIGN PROCESSAMENTO DE DADOS LTDA",
  };
});

afterEach(() => fetchSimulado.mockClear());

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const [chave, valor] of Object.entries(anterior)) {
    if (valor === undefined) delete process.env[chave];
    else process.env[chave] = valor;
  }
  await db.logAuditoria.deleteMany({ where: { usuarioId: { in: criados.usuarios } } });
  await db.operacaoAssinatura.deleteMany({ where: { atoId: { in: criados.atos } } });
  await db.documento.updateMany({ where: { atoId: { in: criados.atos } }, data: { substituidoPorId: null } });
  await db.ato.deleteMany({ where: { id: { in: criados.atos } } });
  await db.pessoa.deleteMany({ where: { id: { in: criados.pessoas } } });
  await db.usuario.deleteMany({ where: { id: { in: criados.usuarios } } });
  await db.$disconnect();
});

// --------------------------------------------------------------- testes

describe("envio pela ZapSign", () => {
  it("cria um documento só, com a âncora da linha de cada signatário, e grava como ZAPSIGN", async () => {
    const { operacao } = await enviada();

    const criacoes = chamadas.filter((c) => c.url.endsWith("/docs/") && c.metodo === "POST");
    expect(criacoes).toHaveLength(1);
    expect(criacoes[0]!.autorizacao).toBe("Bearer token-de-teste");
    // o token nunca vai na URL
    expect(criacoes[0]!.url).not.toContain("token-de-teste");

    const signers = (criacoes[0]!.corpo as { signers: Record<string, unknown>[] }).signers;
    // quem compareceu (solicitante) e o conciliador; o convidado faltou
    expect(signers.map((s) => s.signature_placement).sort()).toEqual([
      "<<assina-conciliador>>",
      "<<assina-solicitante>>",
    ]);

    // selfie tirada em 25/11/2026: ninguém precisa tirar foto do rosto
    expect(signers.every((s) => s.require_selfie_photo === false)).toBe(true);
    expect(operacao.provedor).toBe("ZAPSIGN");
    expect(operacao.status).toBe("AGUARDANDO");
    expect(operacao.totalSignatarios).toBe(2);
  });

  it("documento já enviado não vai de novo (cada criação é cobrada)", async () => {
    const { ata } = await enviada();
    chamadas = [];
    const resposta = await enviarParaAssinatura({}, formulario({ documentoId: ata.id }));
    expect(resposta.erro).toMatch(/já foi enviado/);
    expect(chamadas).toHaveLength(0);
  });
});

describe("retorno (webhook) da ZapSign", () => {
  it("token errado no caminho: 404, sem consultar nada", async () => {
    const resposta = await aviso("token-errado", { token: "qualquer", event_type: "doc_signed" });
    expect(resposta.status).toBe(404);
    expect(chamadas).toHaveLength(0);
  });

  it("não confia no corpo: aviso dizendo 'signed' sem ninguém ter assinado não arquiva nada", async () => {
    const { operacao } = await enviada();
    const resposta = await aviso("segredo-do-webhook", {
      token: operacao.identificadorExterno,
      event_type: "doc_signed",
      status: "signed",
      signed_file: "https://atacante.test/falso.pdf",
    });
    expect(resposta.status).toBe(200);
    const depois = await db.operacaoAssinatura.findUniqueOrThrow({ where: { id: operacao.id } });
    expect(depois.status).toBe("AGUARDANDO");
    expect(depois.assinadoId).toBeNull();
    expect(chamadas.some((c) => c.url.includes("atacante"))).toBe(false);
  });

  it("assinatura parcial, aviso repetido, depois todos: conta uma vez e arquiva uma vez", async () => {
    const { ato, operacao } = await enviada();
    const token = operacao.identificadorExterno;

    assinar(token, `conc.${MARCA}@exemplo.test`);
    await aviso("segredo-do-webhook", { token, event_type: "doc_signed" });
    await aviso("segredo-do-webhook", { token, event_type: "doc_signed" });

    let depois = await db.operacaoAssinatura.findUniqueOrThrow({ where: { id: operacao.id } });
    expect(depois.status).toBe("PARCIAL");
    expect(depois.jaAssinaram).toBe(1);
    expect(
      await db.eventoAto.count({ where: { atoId: ato.id, tipo: "ASSINATURA_REGISTRADA" } })
    ).toBe(1);

    assinar(token, `sol.${MARCA}@exemplo.test`);
    await aviso("segredo-do-webhook", { token, event_type: "doc_signed" });
    await aviso("segredo-do-webhook", { token, event_type: "doc_signed" });

    depois = await db.operacaoAssinatura.findUniqueOrThrow({ where: { id: operacao.id } });
    expect(depois.status).toBe("ARQUIVADA");
    expect(depois.jaAssinaram).toBe(2);
    expect(depois.assinadoId).not.toBeNull();
    expect(
      await db.documento.count({ where: { atoId: ato.id, tipo: "DOCUMENTO_ASSINADO" } })
    ).toBe(1);
    expect(
      await db.eventoAto.count({ where: { atoId: ato.id, tipo: "DOCUMENTO_ASSINADO_ANEXADO" } })
    ).toBe(1);
  });

  it("recusado na ZapSign: marca cancelado", async () => {
    const { operacao } = await enviada();
    naZapSign.get(operacao.identificadorExterno)!.status = "refused";
    await aviso("segredo-do-webhook", { token: operacao.identificadorExterno, event_type: "doc_refused" });
    const depois = await db.operacaoAssinatura.findUniqueOrThrow({ where: { id: operacao.id } });
    expect(depois.status).toBe("CANCELADA");
  });

  it("documento que não é nosso: 200, sem mexer em nada", async () => {
    const resposta = await aviso("segredo-do-webhook", { token: "de-outro-sistema", event_type: "doc_signed" });
    expect(resposta.status).toBe(200);
    expect(await resposta.json()).toMatchObject({ desconhecido: true });
  });

  it("falha técnica na consulta: 500 para a ZapSign reenviar, e marca a falha", async () => {
    const { operacao } = await enviada();
    naZapSign.delete(operacao.identificadorExterno); // consulta passa a dar 404
    const resposta = await aviso("segredo-do-webhook", {
      token: operacao.identificadorExterno,
      event_type: "doc_signed",
    });
    expect(resposta.status).toBe(500);
    const depois = await db.operacaoAssinatura.findUniqueOrThrow({ where: { id: operacao.id } });
    expect(depois.status).toBe("FALHOU");
    expect(depois.ultimoErro).toBeTruthy();
  });
});

describe("assinado com os comprovantes (pedido do cliente em 12/2026)", () => {
  async function assinadaPorTodos() {
    const enviado = await enviada();
    const token = enviado.operacao.identificadorExterno;
    assinar(token, `conc.${MARCA}@exemplo.test`);
    assinar(token, `sol.${MARCA}@exemplo.test`);
    await aviso("segredo-do-webhook", { token, event_type: "doc_signed" });
    return enviado;
  }

  async function paginasDe(documentoId: string) {
    const { PDFDocument } = await import("pdf-lib");
    const doc = await db.documento.findUniqueOrThrow({ where: { id: documentoId } });
    return (await PDFDocument.load(bucket.get(doc.chaveStorage)!)).getPageCount();
  }

  it("arquiva o histórico, valida a assinatura e junta tudo num PDF só, mantendo o original", async () => {
    const { ato, operacao } = await assinadaPorTodos();

    const depois = await db.operacaoAssinatura.findUniqueOrThrow({ where: { id: operacao.id } });
    expect(depois.historicoId).not.toBeNull();
    expect(depois.documentoUnicoId).not.toBeNull();
    expect(depois.assinaturaValida).toBe(true);
    expect(depois.validadaEm).not.toBeNull();
    expect(JSON.parse(depois.validacaoDetalhe!)).toMatchObject({
      autoridade: "AC Certisign Multipla G7",
      certificado: "ZAPSIGN PROCESSAMENTO DE DADOS LTDA",
    });

    // o validador recebe o PDF assinado, com a chave da câmara no cabeçalho
    const validacao = chamadas.find((c) => c.url.endsWith("/validate-pdf-signature"));
    expect(validacao?.autorizacao).toBe("Bearer token-de-teste");
    expect(chamadas.some((c) => c.url.includes("/docs/signer-log/") && c.url.includes("download_pdf=true"))).toBe(true);

    // assinado (2 páginas) + histórico (1) + página de validação (1)
    expect(await paginasDe(depois.documentoUnicoId!)).toBe(4);
    const unico = await db.documento.findUniqueOrThrow({ where: { id: depois.documentoUnicoId! } });
    expect(unico.tipo).toBe("ASSINADO_COM_COMPROVANTES");
    expect(unico.emitidoPelaCamara).toBe(false);
    expect(unico.codigoVerificacao).toBeNull();

    // o assinado original continua lá, intacto e separado
    expect(await db.documento.count({ where: { atoId: ato.id, tipo: "DOCUMENTO_ASSINADO" } })).toBe(1);
    expect(await paginasDe(depois.assinadoId!)).toBe(2);
    expect(await db.documento.count({ where: { atoId: ato.id, tipo: "HISTORICO_ASSINATURA" } })).toBe(1);
  });

  it("aviso repetido depois de tudo pronto não refaz nada nem chama a ZapSign de novo", async () => {
    const { ato, operacao } = await assinadaPorTodos();
    chamadas = [];
    await aviso("segredo-do-webhook", { token: operacao.identificadorExterno, event_type: "doc_signed" });

    expect(chamadas.some((c) => c.url.includes("signer-log") || c.url.includes("validate"))).toBe(false);
    expect(await db.documento.count({ where: { atoId: ato.id, tipo: "ASSINADO_COM_COMPROVANTES" } })).toBe(1);
    expect(await db.documento.count({ where: { atoId: ato.id, tipo: "HISTORICO_ASSINATURA" } })).toBe(1);
  });

  it("validador não confirma a assinatura: registra o resultado e avisa na linha do tempo", async () => {
    respostaDoValidador = { isValid: false, message: "Document does not contain digital signatures" };
    const { ato, operacao } = await assinadaPorTodos();

    const depois = await db.operacaoAssinatura.findUniqueOrThrow({ where: { id: operacao.id } });
    expect(depois.assinaturaValida).toBe(false);
    // o PDF único sai assim mesmo: a página de validação registra a recusa
    expect(depois.documentoUnicoId).not.toBeNull();
    const alerta = await db.eventoAto.findFirst({
      where: { atoId: ato.id, descricao: { contains: "não confirmou a assinatura digital" } },
    });
    expect(alerta?.descricao).toContain("Document does not contain digital signatures");
  });

  it("histórico indisponível: o assinado fica arquivado, a falha vai para a linha do tempo e o botão completa depois", async () => {
    historicoDisponivel = false;
    const { ato, ata, operacao } = await assinadaPorTodos();

    let depois = await db.operacaoAssinatura.findUniqueOrThrow({ where: { id: operacao.id } });
    expect(depois.status).toBe("ARQUIVADA");
    expect(depois.assinadoId).not.toBeNull();
    expect(depois.historicoId).toBeNull();
    expect(depois.documentoUnicoId).toBeNull();
    const falha = await db.eventoAto.findFirst({
      where: { atoId: ato.id, descricao: { contains: "comprovantes da assinatura não foram gerados" } },
    });
    expect(falha?.descricao).toMatch(/instável|Gerar assinado \+ comprovantes/);

    historicoDisponivel = true;
    const resposta = await gerarComprovantesDaAssinaturaDoDocumento({}, formulario({ documentoId: ata.id }));
    expect(resposta.erro).toBeUndefined();
    expect(resposta.aviso).toMatch(/num PDF só/);

    depois = await db.operacaoAssinatura.findUniqueOrThrow({ where: { id: operacao.id } });
    expect(depois.historicoId).not.toBeNull();
    expect(depois.documentoUnicoId).not.toBeNull();

    // segundo clique: nada novo
    const outra = await gerarComprovantesDaAssinaturaDoDocumento({}, formulario({ documentoId: ata.id }));
    expect(outra.aviso).toMatch(/já estavam gerados/);
    expect(await db.documento.count({ where: { atoId: ato.id, tipo: "ASSINADO_COM_COMPROVANTES" } })).toBe(1);
  });

  it("documento ainda não assinado: o botão recusa com explicação", async () => {
    const { ata } = await enviada();
    const resposta = await gerarComprovantesDaAssinaturaDoDocumento({}, formulario({ documentoId: ata.id }));
    expect(resposta.erro).toMatch(/ainda não voltou assinado/);
  });

  it("perfil externo não gera comprovante", async () => {
    const { ata } = await enviada();
    const anteriorSessao = sessao;
    sessao = { id: adminId, papel: Papel.PARTE, subPapelOperador: null };
    try {
      await expect(
        gerarComprovantesDaAssinaturaDoDocumento({}, formulario({ documentoId: ata.id }))
      ).rejects.toThrow(/permissão/);
    } finally {
      sessao = anteriorSessao;
    }
  });
});

describe("retificação com envio pendente na ZapSign", () => {
  it("cancela lá (recusa pela câmara) e marca como cancelado aqui", async () => {
    const { ato, operacao } = await enviada();
    const presentes = (await db.parteDoAto.findMany({ where: { atoId: ato.id, papel: { not: "CONVIDADO" } } })).map(
      (p) => p.id
    );
    const dados = new FormData();
    dados.append("atoId", ato.id);
    dados.append("motivoRetificacao", "Erro de digitação no horário");
    dados.append("horaInicio", "09:00");
    dados.append("horaEncerramento", "09:30");
    for (const id of presentes) dados.append("presente", id);

    const resposta = await retificarAta({}, dados);
    expect(resposta.erro).toBeUndefined();

    const recusa = chamadas.find((c) => c.url.endsWith("/refuse/"));
    expect(recusa?.corpo).toMatchObject({ doc_token: operacao.identificadorExterno });
    const depois = await db.operacaoAssinatura.findUniqueOrThrow({ where: { id: operacao.id } });
    expect(depois.status).toBe("CANCELADA");
  });
});

describe("reenvio pela ZapSign do que ficou pendente na D4Sign", () => {
  async function pendenteNaD4Sign(status: "AGUARDANDO" | "PARCIAL" | "FALHOU" = "AGUARDANDO") {
    const { ato, ata } = await comAtaLavrada();
    const operacao = await db.operacaoAssinatura.create({
      data: {
        atoId: ato.id,
        documentoId: ata.id,
        provedor: "D4SIGN",
        identificadorExterno: `d4-${MARCA}-${ato.numero}`,
        status,
        totalSignatarios: 2,
        jaAssinaram: status === "PARCIAL" ? 1 : 0,
      },
    });
    return { ato, ata, operacao };
  }

  function comD4SignConfigurada<T>(fn: () => Promise<T>): Promise<T> {
    process.env.D4SIGN_TOKEN_API = "d4-token";
    process.env.D4SIGN_UUID_COFRE = "cofre";
    return fn().finally(() => {
      delete process.env.D4SIGN_TOKEN_API;
      delete process.env.D4SIGN_UUID_COFRE;
    });
  }

  it("com a ZapSign desligada: recusa e não cancela nada na D4Sign", async () => {
    const { ata, operacao } = await pendenteNaD4Sign();
    process.env.ASSINATURA_PROVEDOR = "d4sign";
    try {
      const resposta = await reenviarPelaZapSign({}, formulario({ documentoId: ata.id }));
      expect(resposta.erro).toMatch(/ainda não está ligada/);
    } finally {
      process.env.ASSINATURA_PROVEDOR = "zapsign";
    }
    expect(chamadas).toHaveLength(0);
    const intacta = await db.operacaoAssinatura.findUniqueOrThrow({ where: { id: operacao.id } });
    expect(intacta.status).toBe("AGUARDANDO");
  });

  it("ligada: cancela na D4Sign, registra o retrato do envio antigo e envia pela ZapSign", async () => {
    const { ato, ata, operacao } = await pendenteNaD4Sign("PARCIAL");

    const resposta = await comD4SignConfigurada(() =>
      reenviarPelaZapSign({}, formulario({ documentoId: ata.id }))
    );
    expect(resposta.erro).toBeUndefined();

    // cancelou lá, com o UUID da D4Sign
    expect(chamadas.some((c) => c.url.includes(`/documents/${operacao.identificadorExterno}/cancel`))).toBe(true);
    // e criou um documento novo na ZapSign
    const criacao = chamadas.find((c) => c.url.endsWith("/docs/") && c.metodo === "POST");
    expect(criacao).toBeDefined();

    const nova = await db.operacaoAssinatura.findUniqueOrThrow({ where: { documentoId: ata.id } });
    expect(nova.provedor).toBe("ZAPSIGN");
    expect(nova.status).toBe("AGUARDANDO");
    expect(nova.jaAssinaram).toBe(0);

    const retrato = await db.eventoAto.findFirstOrThrow({
      where: { atoId: ato.id, tipo: "ASSINATURA_CANCELADA" },
    });
    expect(retrato.descricao).toContain(operacao.identificadorExterno);
    expect(retrato.descricao).toContain("1 de 2 tinham assinado");
    expect(retrato.descricao).toContain("cancelado para reenvio pela ZapSign");
  });

  it("sem conseguir cancelar na D4Sign: reenvia assim mesmo e avisa para cancelar pelo painel", async () => {
    const { ato, ata } = await pendenteNaD4Sign();
    // D4Sign sem credencial aqui: não há como cancelar daqui
    const resposta = await reenviarPelaZapSign({}, formulario({ documentoId: ata.id }));
    expect(resposta.erro).toBeUndefined();
    const retrato = await db.eventoAto.findFirstOrThrow({
      where: { atoId: ato.id, tipo: "ASSINATURA_CANCELADA" },
    });
    expect(retrato.descricao).toMatch(/cancele pelo painel deles/);
  });

  it("assinado por todos, só o arquivo não voltou (FALHOU): não reenvia", async () => {
    const { ata, operacao } = await pendenteNaD4Sign("FALHOU");
    const resposta = await reenviarPelaZapSign({}, formulario({ documentoId: ata.id }));
    expect(resposta.erro).toMatch(/pendente na D4Sign/);
    expect((await db.operacaoAssinatura.findUniqueOrThrow({ where: { id: operacao.id } })).provedor).toBe("D4SIGN");
  });
});
