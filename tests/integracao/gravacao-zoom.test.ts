/**
 * Gravação da sessão trazida do Zoom (pedido do cliente em 12/2026), contra o
 * banco de verdade. A API do Zoom é simulada.
 *
 * O que se prova aqui:
 *  - o aviso só é aceito com a assinatura HMAC certa; o desafio de validação
 *    do endereço é respondido;
 *  - recording.completed arquiva um vídeo, o chat e a transcrição, ligados ao
 *    procedimento da reunião, e responde antes de baixar (after);
 *  - aviso repetido e botão não duplicam arquivo (id do arquivo no Zoom);
 *  - reunião de fora da câmara é ignorada; resposta de outra reunião é recusada;
 *  - Interessado e procurador não veem os arquivos da sessão, mesmo depois da
 *    sessão; a equipe vê.
 */
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Papel, TipoPessoa } from "@prisma/client";

const MARCA = `g${process.pid}${Date.now()}`.slice(-12);

let sessao: { id: string; papel: Papel; subPapelOperador: null; pessoaId?: string | null } | null = null;

vi.mock("@/auth", () => ({ auth: vi.fn(async () => (sessao ? { user: sessao } : null)) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Map()) }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));

/** o trabalho que a rota deixa para depois da resposta: o teste espera por ele */
const depois = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: (tarefa: () => Promise<unknown>) => {
    depois.push(Promise.resolve().then(tarefa));
  },
}));

const bucket = vi.hoisted(() => new Map<string, Buffer>());
/** como o de verdade, cada envio ganha chave própria (lá, pelo carimbo de tempo) */
const sequencia = vi.hoisted(() => ({ n: 0 }));
vi.mock("@/lib/storage", () => ({
  montarChave: vi.fn(
    (atoId: string, pasta: string, nome: string) => `atos/${atoId}/${pasta}/${++sequencia.n}-${nome}`
  ),
  baixarArquivo: vi.fn(async (chave: string) => bucket.get(chave)),
  calcularHash: vi.fn(() => "hash-de-teste"),
  removerArquivo: vi.fn(async (chave: string) => {
    bucket.delete(chave);
  }),
  enviarArquivo: vi.fn(async (p: { chave: string; conteudo: Buffer }) => {
    bucket.set(p.chave, p.conteudo);
    return { chave: p.chave, hashSha256: "hash-de-teste", tamanhoBytes: p.conteudo.length };
  }),
}));

const SEGREDO = "segredo-do-webhook-do-zoom";
const AMBIENTE = {
  ZOOM_ACCOUNT_ID: "conta",
  ZOOM_CLIENT_ID: "cliente",
  ZOOM_CLIENT_SECRET: "segredo",
  ZOOM_WEBHOOK_SECRET_TOKEN: SEGREDO,
};
const anterior: Record<string, string | undefined> = {};

const { db } = await import("@/lib/db");
const { POST: webhookZoom } = await import("@/app/api/webhooks/zoom/route");
const { buscarGravacaoDaSessao } = await import("@/acoes/gravacao");
const { buscarAto } = await import("@/lib/consultas");

// ------------------------------------------------------- Zoom simulado

type Chamada = { url: string; metodo: string; autorizacao: string | null };
let chamadas: Chamada[] = [];
/** gravações "lá no Zoom", pelo número ou pelo uuid da reunião */
const noZoom = new Map<string, Record<string, unknown>>();

function respostaJson(dados: unknown, status = 200) {
  return new Response(JSON.stringify(dados), { status, headers: { "Content-Type": "application/json" } });
}

const fetchSimulado = vi.fn(async (entrada: string | URL | Request, init?: RequestInit) => {
  const url = String(entrada);
  const metodo = init?.method ?? "GET";
  chamadas.push({ url, metodo, autorizacao: new Headers(init?.headers).get("authorization") });

  if (url.startsWith("https://zoom.us/oauth/token")) {
    return respostaJson({ access_token: "token-do-zoom", expires_in: 3600 });
  }
  const gravacao = url.match(/^https:\/\/api\.zoom\.us\/v2\/meetings\/([^/]+)\/recordings$/);
  if (gravacao && metodo === "GET") {
    const chave = decodeURIComponent(decodeURIComponent(gravacao[1]!));
    const dados = noZoom.get(chave);
    return dados ? respostaJson(dados) : respostaJson({ code: 3301, message: "There is no recording for this meeting" }, 404);
  }
  const arquivo = url.match(/^https:\/\/us06web\.zoom\.us\/rec\/download\/(.+)$/);
  if (arquivo) return new Response(new TextEncoder().encode(`conteúdo ${arquivo[1]}`), { status: 200 });
  return respostaJson({ message: `rota inesperada ${metodo} ${url}` }, 500);
});

function gravacaoNoZoom(idReuniao: string, uuid: string, prefixo: string, extra: Record<string, unknown>[] = []) {
  const arquivo = (id: string, file_type: string, recording_type: string, ext: string) => ({
    id: `${prefixo}-${id}`,
    file_type,
    recording_type,
    file_extension: ext,
    file_size: 1000,
    status: "completed",
    recording_start: "2026-12-16T17:00:00Z",
    download_url: `https://us06web.zoom.us/rec/download/${prefixo}-${id}`,
  });
  const dados = {
    uuid,
    id: Number(idReuniao),
    start_time: "2026-12-16T17:00:00Z",
    recording_files: [
      arquivo("video", "MP4", "active_speaker", "MP4"),
      arquivo("galeria", "MP4", "gallery_view", "MP4"),
      arquivo("audio", "M4A", "audio_only", "M4A"),
      arquivo("chat", "CHAT", "chat_file", "TXT"),
      arquivo("transcricao", "TRANSCRIPT", "audio_transcript", "VTT"),
      ...extra,
    ],
  };
  noZoom.set(idReuniao, dados);
  noZoom.set(uuid, dados);
}

// --------------------------------------------------------------- dados

const criados = { atos: [] as string[], pessoas: [] as string[], usuarios: [] as string[] };
let adminId: string;
let solicitanteId: string;
let procuradorId: string;
let contador = 0;

async function procedimentoComSala(status: "SESSAO_REALIZADA" | "CONVIDADO_CONVOCADO" = "SESSAO_REALIZADA") {
  contador++;
  const idReuniao = `8${String(Date.now()).slice(-9)}${contador}`;
  const ato = await db.ato.create({
    data: {
      numero: `2095.${MARCA.slice(-4)}${contador}`,
      criadoPorId: adminId,
      status,
      idReuniao,
      linkVideoconferencia: `https://zoom.us/j/${idReuniao}`,
      partes: {
        create: [
          { pessoaId: solicitanteId, papel: "SOLICITANTE", compareceu: true },
          { pessoaId: procuradorId, papel: "PROCURADOR", compareceu: true },
        ],
      },
    },
  });
  criados.atos.push(ato.id);
  return { ato, idReuniao };
}

function assinado(corpo: string, carimbo = String(Math.floor(Date.now() / 1000)), segredo = SEGREDO) {
  return new Request("https://app.consensus.test/api/webhooks/zoom", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-zm-request-timestamp": carimbo,
      "x-zm-signature": `v0=${createHmac("sha256", segredo).update(`v0:${carimbo}:${corpo}`).digest("hex")}`,
    },
    body: corpo,
  });
}

function avisoDeGravacao(idReuniao: string, uuid: string, evento = "recording.completed") {
  return JSON.stringify({
    event: evento,
    event_ts: Date.now(),
    payload: {
      account_id: "conta",
      object: {
        id: Number(idReuniao),
        uuid,
        // o que vier aqui é ignorado: os arquivos vêm da API
        recording_files: [{ id: "falso", download_url: "https://atacante.test/falso.mp4" }],
      },
    },
  });
}

async function esperarOQueFicouParaDepois() {
  await Promise.all(depois.splice(0));
}

function formulario(campos: Record<string, string>) {
  const dados = new FormData();
  for (const [chave, valor] of Object.entries(campos)) dados.append(chave, valor);
  return dados;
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
  const solicitante = await db.pessoa.create({
    data: { tipo: TipoPessoa.FISICA, nome: `Solicitante ${MARCA}`, documento: `${MARCA}01` },
  });
  const procurador = await db.pessoa.create({
    data: { tipo: TipoPessoa.FISICA, nome: `Procuradora ${MARCA}`, documento: `${MARCA}02` },
  });
  solicitanteId = solicitante.id;
  procuradorId = procurador.id;
  criados.pessoas.push(solicitante.id, procurador.id);
});

beforeEach(() => {
  chamadas = [];
  sessao = { id: adminId, papel: Papel.ADMIN, subPapelOperador: null };
});

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const [chave, valor] of Object.entries(anterior)) {
    if (valor === undefined) delete process.env[chave];
    else process.env[chave] = valor;
  }
  await db.logAuditoria.deleteMany({ where: { usuarioId: { in: criados.usuarios } } });
  await db.logAuditoria.deleteMany({ where: { entidade: "Documento", metadados: { path: ["origem"], equals: "webhook Zoom" } } });
  await db.ato.deleteMany({ where: { id: { in: criados.atos } } });
  await db.pessoa.deleteMany({ where: { id: { in: criados.pessoas } } });
  await db.usuario.deleteMany({ where: { id: { in: criados.usuarios } } });
  await db.$disconnect();
});

// --------------------------------------------------------------- testes

describe("porta do webhook do Zoom", () => {
  it("responde o desafio de validação do endereço", async () => {
    const corpo = JSON.stringify({ event: "endpoint.url_validation", payload: { plainToken: "abc123" } });
    const resposta = await webhookZoom(assinado(corpo));
    expect(resposta.status).toBe(200);
    expect(await resposta.json()).toEqual({
      plainToken: "abc123",
      encryptedToken: createHmac("sha256", SEGREDO).update("abc123").digest("hex"),
    });
  });

  it("assinatura com outro segredo: 401, sem consultar nada", async () => {
    const { idReuniao } = await procedimentoComSala();
    const resposta = await webhookZoom(assinado(avisoDeGravacao(idReuniao, "u"), undefined, "outro-segredo"));
    expect(resposta.status).toBe(401);
    await esperarOQueFicouParaDepois();
    expect(chamadas).toHaveLength(0);
  });

  it("aviso antigo (carimbo de mais de 5 minutos): 401", async () => {
    const { idReuniao } = await procedimentoComSala();
    const velho = String(Math.floor(Date.now() / 1000) - 600);
    const resposta = await webhookZoom(assinado(avisoDeGravacao(idReuniao, "u"), velho));
    expect(resposta.status).toBe(401);
  });

  it("sem o segredo configurado, a rota não existe", async () => {
    delete process.env.ZOOM_WEBHOOK_SECRET_TOKEN;
    try {
      const resposta = await webhookZoom(assinado(avisoDeGravacao("1", "u")));
      expect(resposta.status).toBe(404);
    } finally {
      process.env.ZOOM_WEBHOOK_SECRET_TOKEN = SEGREDO;
    }
  });
});

describe("gravação da sessão pelo aviso do Zoom", () => {
  it("arquiva o vídeo (uma visão), o chat e a transcrição, ligados ao procedimento", async () => {
    const { ato, idReuniao } = await procedimentoComSala();
    const uuid = `uuid-${idReuniao}==`;
    gravacaoNoZoom(idReuniao, uuid, `a${idReuniao}`);

    const resposta = await webhookZoom(assinado(avisoDeGravacao(idReuniao, uuid)));
    expect(resposta.status).toBe(200);
    await esperarOQueFicouParaDepois();

    const documentos = await db.documento.findMany({ where: { atoId: ato.id }, orderBy: { tipo: "asc" } });
    expect(documentos.map((d) => [d.tipo, d.mimeType])).toEqual([
      ["GRAVACAO_SESSAO", "video/mp4"],
      ["CONVERSA_SESSAO", "text/plain"],
      ["TRANSCRICAO_SESSAO", "text/vtt"],
    ]);
    expect(documentos.find((d) => d.tipo === "GRAVACAO_SESSAO")?.idExterno).toBe(`a${idReuniao}-video`);
    expect(documentos.every((d) => d.nomeArquivo.startsWith(ato.numero))).toBe(true);
    expect(documentos.every((d) => !d.emitidoPelaCamara && d.codigoVerificacao === null)).toBe(true);

    // a ocorrência exata, pelo uuid do aviso; nada do corpo do aviso foi baixado
    expect(chamadas.some((c) => c.url.includes(`/meetings/${encodeURIComponent(uuid)}/recordings`))).toBe(true);
    expect(chamadas.some((c) => c.url.includes("atacante"))).toBe(false);
    // o download leva a chave da câmara
    const download = chamadas.find((c) => c.url.includes("/rec/download/"));
    expect(download?.autorizacao).toBe("Bearer token-do-zoom");

    const evento = await db.eventoAto.findFirst({
      where: { atoId: ato.id, descricao: { contains: "trazida do Zoom" } },
    });
    expect(evento?.descricao).toContain("vídeo, conversa (chat), transcrição");
  });

  it("aviso repetido e transcrição que chega depois: não duplica nada", async () => {
    const { ato, idReuniao } = await procedimentoComSala();
    const uuid = `uuid-${idReuniao}==`;
    gravacaoNoZoom(idReuniao, uuid, `b${idReuniao}`);

    await webhookZoom(assinado(avisoDeGravacao(idReuniao, uuid)));
    await webhookZoom(assinado(avisoDeGravacao(idReuniao, uuid)));
    await webhookZoom(assinado(avisoDeGravacao(idReuniao, uuid, "recording.transcript_completed")));
    await esperarOQueFicouParaDepois();

    const documentos = await db.documento.findMany({ where: { atoId: ato.id } });
    expect(documentos).toHaveLength(3);
    // cópia que subiu duas vezes na corrida não fica sobrando no bucket
    const doAto = [...bucket.keys()].filter((k) => k.startsWith(`atos/${ato.id}/`));
    expect(doAto.sort()).toEqual(documentos.map((d) => d.chaveStorage).sort());
  });

  it("reunião que não é de procedimento nenhum: 200, sem consultar o Zoom", async () => {
    const resposta = await webhookZoom(assinado(avisoDeGravacao("99999999999", "x")));
    expect(resposta.status).toBe(200);
    expect(await resposta.json()).toMatchObject({ desconhecido: true });
    await esperarOQueFicouParaDepois();
    expect(chamadas.some((c) => c.url.includes("/recordings"))).toBe(false);
  });

  it("o Zoom devolve gravação de outra reunião: nada é arquivado e a falha vai para a linha do tempo", async () => {
    const { ato, idReuniao } = await procedimentoComSala();
    const uuid = `uuid-${idReuniao}==`;
    gravacaoNoZoom("11111111111", uuid, `c${idReuniao}`);

    await webhookZoom(assinado(avisoDeGravacao(idReuniao, uuid)));
    await esperarOQueFicouParaDepois();

    expect(await db.documento.count({ where: { atoId: ato.id } })).toBe(0);
    const falha = await db.eventoAto.findFirst({
      where: { atoId: ato.id, descricao: { contains: "não foi trazida do Zoom" } },
    });
    expect(falha?.descricao).toContain("outra reunião");
  });
});

describe("botão Buscar gravação no Zoom", () => {
  it("traz a gravação da última ocorrência; no segundo clique diz que já está lá", async () => {
    const { ato, idReuniao } = await procedimentoComSala();
    gravacaoNoZoom(idReuniao, `uuid-${idReuniao}==`, `d${idReuniao}`);

    const primeira = await buscarGravacaoDaSessao({}, formulario({ atoId: ato.id }));
    expect(primeira.erro).toBeUndefined();
    expect(primeira.aviso).toMatch(/Gravação arquivada/);
    expect(chamadas.some((c) => c.url.endsWith(`/meetings/${idReuniao}/recordings`))).toBe(true);

    const segunda = await buscarGravacaoDaSessao({}, formulario({ atoId: ato.id }));
    expect(segunda.aviso).toMatch(/já está no repositório/);
    expect(await db.documento.count({ where: { atoId: ato.id } })).toBe(3);
  });

  it("sem gravação no Zoom: explica que a sessão precisa ser gravada na nuvem", async () => {
    const { ato } = await procedimentoComSala();
    const resposta = await buscarGravacaoDaSessao({}, formulario({ atoId: ato.id }));
    expect(resposta.aviso).toMatch(/não tem gravação desta sessão/);
  });

  it("Zoom ainda processando: avisa para tentar depois", async () => {
    const { ato, idReuniao } = await procedimentoComSala();
    noZoom.set(idReuniao, {
      id: Number(idReuniao),
      recording_files: [
        {
          id: "p1",
          file_type: "MP4",
          recording_type: "active_speaker",
          status: "processing",
          download_url: "https://us06web.zoom.us/rec/download/p1",
        },
      ],
    });
    const resposta = await buscarGravacaoDaSessao({}, formulario({ atoId: ato.id }));
    expect(resposta.aviso).toMatch(/ainda está processando/);
    expect(await db.documento.count({ where: { atoId: ato.id } })).toBe(0);
  });

  it("perfil externo não aciona", async () => {
    const { ato } = await procedimentoComSala();
    sessao = { id: adminId, papel: Papel.PARTE, subPapelOperador: null, pessoaId: solicitanteId };
    await expect(buscarGravacaoDaSessao({}, formulario({ atoId: ato.id }))).rejects.toThrow(/permissão/);
  });
});

describe("quem vê a gravação", () => {
  it("Interessado e procurador não veem os arquivos da sessão, mesmo depois dela; a equipe vê", async () => {
    const { ato, idReuniao } = await procedimentoComSala();
    gravacaoNoZoom(idReuniao, `uuid-${idReuniao}==`, `e${idReuniao}`);
    await buscarGravacaoDaSessao({}, formulario({ atoId: ato.id }));
    // e um documento comum, que o Interessado vê depois da sessão
    await db.documento.create({
      data: {
        atoId: ato.id,
        tipo: "ATA",
        nomeArquivo: "ata.pdf",
        chaveStorage: "x",
        mimeType: "application/pdf",
        tamanhoBytes: 1,
        hashSha256: "h",
      },
    });

    const daEquipe = await buscarAto(ato.id);
    expect(daEquipe?.documentos.map((d) => d.tipo).sort()).toEqual(
      ["ATA", "CONVERSA_SESSAO", "GRAVACAO_SESSAO", "TRANSCRICAO_SESSAO"]
    );

    sessao = { id: adminId, papel: Papel.PARTE, subPapelOperador: null, pessoaId: solicitanteId };
    const doInteressado = await buscarAto(ato.id);
    expect(doInteressado?.documentos.map((d) => d.tipo)).toEqual(["ATA"]);

    sessao = { id: adminId, papel: Papel.PROCURADOR, subPapelOperador: null, pessoaId: procuradorId };
    const doProcurador = await buscarAto(ato.id);
    expect(doProcurador?.documentos.map((d) => d.tipo)).toEqual(["ATA"]);
  });
});
