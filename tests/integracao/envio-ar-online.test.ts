/**
 * Envio da Carta-Convite pela AR Online, contra o banco de verdade. A API da
 * AR Online é simulada: todo envio lá é cobrado.
 *
 * Pedido do cliente em 12/2026, o que se prova aqui:
 *  - a carta ao Interessado Solicitante sai somente por WhatsApp;
 *  - a carta ao Interessado Convidado sai somente por e-mail;
 *  - faltando o contato do canal, o envio é recusado antes de ser registrado;
 *  - entregue, a prova de entrega fica arquivada no procedimento: o
 *    comprovante (WhatsApp) ou o laudo (e-mail);
 *  - comprovante ainda não liberado: o webhook pede reenvio, e o botão
 *    "Buscar comprovante" arquiva depois, uma vez só;
 *  - entregue a carta ao Solicitante, a data de entrega da AR Online vira a
 *    ciência e o prazo da documentação é recalculado — sem sobrescrever a
 *    data que o operador já tenha informado;
 *  - a carta e a prova de entrega viram também um documento único, num PDF
 *    só, sem mexer nos originais.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Papel, TipoPessoa } from "@prisma/client";

const MARCA = `r${process.pid}${Date.now()}`.slice(-12);

let sessao: { id: string; papel: Papel; subPapelOperador: null } | null = null;

vi.mock("@/auth", () => ({ auth: vi.fn(async () => (sessao ? { user: sessao } : null)) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Map()) }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
/** PDF de verdade, com tantas páginas, para o documento único poder juntar */
async function pdfDePaginas(paginas: number): Promise<Buffer> {
  const { PDFDocument } = await import("pdf-lib");
  const pdf = await PDFDocument.create();
  for (let i = 0; i < paginas; i++) pdf.addPage();
  return Buffer.from(await pdf.save());
}

/** o bucket simulado: o que foi enviado volta no download; o resto é a carta (2 páginas) */
const bucket = vi.hoisted(() => new Map<string, Buffer>());
vi.mock("@/lib/storage", () => ({
  montarChave: vi.fn((atoId: string, pasta: string, nome: string) => `atos/${atoId}/${pasta}/${nome}`),
  baixarArquivo: vi.fn(async (chave: string) => bucket.get(chave) ?? (await pdfDePaginas(2))),
  calcularHash: vi.fn(() => "hash-de-teste"),
  enviarArquivo: vi.fn(async (p: { chave: string; conteudo: Buffer }) => {
    bucket.set(p.chave, p.conteudo);
    return { chave: p.chave, hashSha256: "hash-de-teste", tamanhoBytes: p.conteudo.length };
  }),
}));

// antes dos imports: a URL base da AR Online é lida quando o módulo carrega
const AMBIENTE = {
  AR_ONLINE_TOKEN: "token-de-teste",
  AR_ONLINE_BASE_URL: "https://api.ar-online.test",
  AR_ONLINE_TEMPLATE_WHATSAPP: "template-carta",
  AR_ONLINE_WEBHOOK_TOKEN: "segredo-do-webhook",
};
const anterior: Record<string, string | undefined> = {};
for (const [chave, valor] of Object.entries(AMBIENTE)) {
  anterior[chave] = process.env[chave];
  process.env[chave] = valor;
}

const { db } = await import("@/lib/db");
const { calcularPrazoDocumentacao } = await import("@/lib/prazos");
const { registrarEnvio, buscarProvaDeEntrega, gerarDocumentoUnicoDoEnvio } = await import(
  "@/acoes/documentos"
);
const { POST: webhookArOnline } = await import("@/app/api/webhooks/ar-online/route");

// ------------------------------------------------------ AR Online simulada

type Chamada = { url: string; metodo: string; corpo: Record<string, unknown> | null };
let chamadas: Chamada[] = [];
let proximoProtocolo = 0;
/** protocolos cujo comprovante a AR Online já liberou */
const comprovanteLiberado = new Set<string>();

function respostaJson(dados: unknown, status = 200) {
  return new Response(JSON.stringify(dados), { status, headers: { "Content-Type": "application/json" } });
}

const fetchSimulado = vi.fn(async (entrada: string | URL | Request, init?: RequestInit) => {
  const url = String(entrada);
  const metodo = init?.method ?? "GET";
  const corpo = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
  chamadas.push({ url, metodo, corpo });
  const caminho = url.replace("https://api.ar-online.test", "");

  if (caminho === "/gw/email" && metodo === "POST") {
    return respostaJson({ idEmail: `prot-${MARCA}-${++proximoProtocolo}` }, 201);
  }
  const comprovante = caminho.match(/^\/gw\/sending-proof\/(.+)$/);
  if (comprovante) {
    const protocolo = decodeURIComponent(comprovante[1]!);
    if (!comprovanteLiberado.has(protocolo)) {
      return respostaJson(
        {
          statusCode: 404,
          message: "O comprovante consultado ainda não possui o status final para o Whatsapp",
        },
        404
      );
    }
    // comprovante de 1 página
    return respostaJson({ content: (await pdfDePaginas(1)).toString("base64") });
  }
  if (/^\/gw\/whatsapp\/[^/]+$/.test(caminho) && metodo === "GET") {
    // 04/12/2026 08:30 em Brasília = 11:30 UTC
    return respostaJson({ description: "Entregue", dateDelivery: "04/12/2026 08:30:00" });
  }
  if (/^\/gw\/email\/laudo\/.+$/.test(caminho)) {
    // laudo de 3 páginas
    return new Response(new Uint8Array(await pdfDePaginas(3)), {
      status: 200,
      headers: { "Content-Type": "application/pdf" },
    });
  }
  return respostaJson({ message: `rota inesperada ${metodo} ${caminho}` }, 500);
});


// --------------------------------------------------------------- dados

const criados = { atos: [] as string[], pessoas: [] as string[], usuarios: [] as string[] };
let adminId: string;
const pessoas: Record<string, string> = {};
let contador = 0;

async function pessoa(nome: string, documento: string, email: string | null, telefone: string | null) {
  const p = await db.pessoa.create({
    data: { tipo: TipoPessoa.FISICA, nome: `${nome} ${MARCA}`, documento, email, telefone },
  });
  criados.pessoas.push(p.id);
  return p.id;
}

function formulario(campos: Record<string, string>) {
  const dados = new FormData();
  for (const [chave, valor] of Object.entries(campos)) dados.append(chave, valor);
  return dados;
}

async function procedimentoComCartas() {
  contador++;
  const ato = await db.ato.create({
    data: {
      numero: `2095.${MARCA.slice(-4)}${String(contador).padStart(2, "0")}`,
      criadoPorId: adminId,
      status: "AGUARDANDO_DOCUMENTACAO",
      dataReservada: new Date("2026-12-20T13:00:00Z"),
      partes: {
        create: [
          { pessoaId: pessoas.solicitante!, papel: "SOLICITANTE" },
          { pessoaId: pessoas.convidado!, papel: "CONVIDADO" },
        ],
      },
    },
  });
  criados.atos.push(ato.id);
  const carta = (tipo: "CARTA_CONVITE_SOLICITANTE" | "CARTA_CONVITE_CONVIDADO") =>
    db.documento.create({
      data: {
        atoId: ato.id,
        tipo,
        codigoVerificacao: `CO-CC-${MARCA}-${contador}-${tipo.slice(-3)}`,
        emitidoPelaCamara: true,
        nomeArquivo: `${tipo}.pdf`,
        chaveStorage: `atos/${ato.id}/${tipo}.pdf`,
        mimeType: "application/pdf",
        tamanhoBytes: 10,
        hashSha256: "hash",
      },
    });
  return {
    ato,
    cartaSolicitante: await carta("CARTA_CONVITE_SOLICITANTE"),
    cartaConvidado: await carta("CARTA_CONVITE_CONVIDADO"),
  };
}

function enviar(atoId: string, documentoId: string, destinatarioId: string) {
  return registrarEnvio(
    {},
    formulario({ atoId, documentoId, destinatarioId, canal: "AR_DIGITAL" })
  );
}

function aviso(corpo: Record<string, unknown>) {
  return webhookArOnline(
    new Request("https://app.consensus.test/api/webhooks/ar-online", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "segredo-do-webhook" },
      body: JSON.stringify(corpo),
    })
  );
}

const disparos = () => chamadas.filter((c) => c.metodo === "POST" && c.url.endsWith("/gw/email"));

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchSimulado);

  const admin = await db.usuario.create({
    data: { nome: `Adm ${MARCA}`, email: `adm.${MARCA}@exemplo.test`, senhaHash: "x", papel: Papel.ADMIN },
  });
  adminId = admin.id;
  criados.usuarios.push(admin.id);
  sessao = { id: adminId, papel: Papel.ADMIN, subPapelOperador: null };
  pessoas.solicitante = await pessoa("Solicitante", `${MARCA}01`, `sol.${MARCA}@exemplo.test`, "(11) 98888-7777");
  pessoas.convidado = await pessoa("Convidado", `${MARCA}02`, `conv.${MARCA}@exemplo.test`, "(11) 97777-6666");
  pessoas.semCelular = await pessoa("Sem Celular", `${MARCA}03`, `sc.${MARCA}@exemplo.test`, null);
  pessoas.semEmail = await pessoa("Sem Email", `${MARCA}04`, null, "(11) 96666-5555");
});

beforeEach(() => {
  chamadas = [];
});

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const [chave, valor] of Object.entries(anterior)) {
    if (valor === undefined) delete process.env[chave];
    else process.env[chave] = valor;
  }
  await db.logAuditoria.deleteMany({ where: { usuarioId: { in: criados.usuarios } } });
  await db.logAuditoria.deleteMany({
    where: { usuarioId: null, metadados: { path: ["protocolo"], string_contains: MARCA } },
  });
  await db.envio.deleteMany({ where: { atoId: { in: criados.atos } } });
  await db.ato.deleteMany({ where: { id: { in: criados.atos } } });
  await db.pessoa.deleteMany({ where: { id: { in: criados.pessoas } } });
  await db.usuario.deleteMany({ where: { id: { in: criados.usuarios } } });
  await db.$disconnect();
});

// --------------------------------------------------------------- testes

describe("canal de cada Carta-Convite", () => {
  it("ao Interessado Solicitante sai somente por WhatsApp", async () => {
    const { ato, cartaSolicitante } = await procedimentoComCartas();
    expect(await enviar(ato.id, cartaSolicitante.id, pessoas.solicitante!)).toEqual({
      aviso: "Envio registrado.",
    });

    const [disparo] = disparos();
    expect(disparo?.corpo?.to).toBeUndefined();
    expect(disparo?.corpo?.whatsapp).toMatchObject({
      number: "11988887777",
      variables: { template: "template-carta" },
    });

    const envio = await db.envio.findFirstOrThrow({ where: { atoId: ato.id } });
    expect(envio.canaisExternos).toEqual(["whatsapp"]);
    expect(envio.protocoloExterno).toMatch(/^prot-/);
  });

  it("ao Interessado Convidado sai somente por e-mail", async () => {
    const { ato, cartaConvidado } = await procedimentoComCartas();
    expect(await enviar(ato.id, cartaConvidado.id, pessoas.convidado!)).toEqual({
      aviso: "Envio registrado.",
    });

    const [disparo] = disparos();
    expect(disparo?.corpo?.to).toBe(`conv.${MARCA}@exemplo.test`);
    expect(disparo?.corpo?.whatsapp).toBeUndefined();

    const envio = await db.envio.findFirstOrThrow({ where: { atoId: ato.id } });
    expect(envio.canaisExternos).toEqual(["email"]);
  });

  it("Solicitante sem celular: recusa sem registrar envio nem disparar", async () => {
    const { ato, cartaSolicitante } = await procedimentoComCartas();
    const resposta = await enviar(ato.id, cartaSolicitante.id, pessoas.semCelular!);
    expect(resposta.erro).toMatch(/somente por WhatsApp/);
    expect(disparos()).toHaveLength(0);
    expect(await db.envio.count({ where: { atoId: ato.id } })).toBe(0);
  });

  it("Convidado sem e-mail: recusa sem registrar envio nem disparar", async () => {
    const { ato, cartaConvidado } = await procedimentoComCartas();
    const resposta = await enviar(ato.id, cartaConvidado.id, pessoas.semEmail!);
    expect(resposta.erro).toMatch(/somente por e-mail/);
    expect(disparos()).toHaveLength(0);
    expect(await db.envio.count({ where: { atoId: ato.id } })).toBe(0);
  });
});

describe("comprovante de entrega no procedimento", () => {
  it("WhatsApp entregue: arquiva o comprovante e vincula ao envio", async () => {
    const { ato, cartaSolicitante } = await procedimentoComCartas();
    await enviar(ato.id, cartaSolicitante.id, pessoas.solicitante!);
    const envio = await db.envio.findFirstOrThrow({ where: { atoId: ato.id } });
    comprovanteLiberado.add(envio.protocoloExterno!);

    const resposta = await aviso({
      notificationID: envio.protocoloExterno,
      channel: "whatsapp",
      description: "Entregue",
    });
    expect(resposta.status).toBe(200);

    const depois = await db.envio.findUniqueOrThrow({
      where: { id: envio.id },
      include: { comprovante: true },
    });
    expect(depois.status).toBe("ENTREGUE");
    expect(depois.comprovante?.tipo).toBe("COMPROVANTE_ENTREGA");
    expect(depois.comprovante?.nomeArquivo).toBe(`comprovante-entrega-${envio.protocoloExterno}.pdf`);
    // o laudo é só de e-mail: não pode ter sido pedido
    expect(chamadas.some((c) => c.url.includes("/laudo/"))).toBe(false);
  });

  it("e-mail entregue: arquiva o laudo, como antes", async () => {
    const { ato, cartaConvidado } = await procedimentoComCartas();
    await enviar(ato.id, cartaConvidado.id, pessoas.convidado!);
    const envio = await db.envio.findFirstOrThrow({ where: { atoId: ato.id } });

    const resposta = await aviso({
      notificationID: envio.protocoloExterno,
      channel: "email",
      description: "Entregue",
    });
    expect(resposta.status).toBe(200);

    const depois = await db.envio.findUniqueOrThrow({
      where: { id: envio.id },
      include: { comprovante: true },
    });
    expect(depois.comprovante?.tipo).toBe("LAUDO_AR");
  });

  it("comprovante ainda não liberado: webhook pede reenvio; o botão arquiva depois, uma vez só", async () => {
    const { ato, cartaSolicitante } = await procedimentoComCartas();
    await enviar(ato.id, cartaSolicitante.id, pessoas.solicitante!);
    const envio = await db.envio.findFirstOrThrow({ where: { atoId: ato.id } });

    const resposta = await aviso({
      notificationID: envio.protocoloExterno,
      channel: "whatsapp",
      description: "Entregue",
    });
    expect(resposta.status).toBe(503);
    expect((await db.envio.findUniqueOrThrow({ where: { id: envio.id } })).comprovanteId).toBeNull();

    const cedo = await buscarProvaDeEntrega({}, formulario({ atoId: ato.id, envioId: envio.id }));
    expect(cedo.erro).toMatch(/ainda não liberou/);

    comprovanteLiberado.add(envio.protocoloExterno!);
    const pronto = await buscarProvaDeEntrega({}, formulario({ atoId: ato.id, envioId: envio.id }));
    expect(pronto).toEqual({ aviso: "Prova de entrega arquivada no procedimento." });

    const denovo = await buscarProvaDeEntrega({}, formulario({ atoId: ato.id, envioId: envio.id }));
    expect(denovo).toEqual({ aviso: "A prova de entrega já está arquivada." });

    // o webhook atrasado também não duplica
    await aviso({ notificationID: envio.protocoloExterno, channel: "whatsapp", description: "Lido" });
    expect(
      await db.documento.count({ where: { atoId: ato.id, tipo: "COMPROVANTE_ENTREGA" } })
    ).toBe(1);
  });
});

describe("ciência do Interessado Solicitante pela entrega (decisão do cliente em 12/2026)", () => {
  async function prazoConfigurado() {
    const config = await db.configuracaoSistema.findFirst();
    return config?.prazoDocumentacaoDias ?? 15;
  }

  it("WhatsApp entregue: grava a data da AR Online como ciência e recalcula o prazo", async () => {
    const { ato, cartaSolicitante } = await procedimentoComCartas();
    await enviar(ato.id, cartaSolicitante.id, pessoas.solicitante!);
    const envio = await db.envio.findFirstOrThrow({ where: { atoId: ato.id } });
    comprovanteLiberado.add(envio.protocoloExterno!);

    // 03/12/2026 10:15 em Brasília = 13:15 UTC
    await aviso({
      notificationID: envio.protocoloExterno,
      channel: "whatsapp",
      description: "Entregue",
      dateDelivery: "03/12/2026 10:15:00",
    });

    const recebidoEm = new Date("2026-12-03T13:15:00Z");
    const depois = await db.ato.findUniqueOrThrow({ where: { id: ato.id } });
    expect(depois.dataCienciaSolicitante).toEqual(recebidoEm);
    expect(depois.prazoDocumentacaoAte).toEqual(
      calcularPrazoDocumentacao(recebidoEm, await prazoConfigurado())
    );
    expect((await db.envio.findUniqueOrThrow({ where: { id: envio.id } })).entregueEm).toEqual(
      recebidoEm
    );

    const evento = await db.eventoAto.findFirst({
      where: { atoId: ato.id, descricao: { contains: "Ciência do Interessado Solicitante" } },
    });
    expect(evento?.descricao).toMatch(/03\/12\/2026, conforme a entrega confirmada pela AR Online/);
  });

  it("avisos seguintes (Visualizado, Lido) não mudam a data", async () => {
    const { ato, cartaSolicitante } = await procedimentoComCartas();
    await enviar(ato.id, cartaSolicitante.id, pessoas.solicitante!);
    const envio = await db.envio.findFirstOrThrow({ where: { atoId: ato.id } });
    comprovanteLiberado.add(envio.protocoloExterno!);

    await aviso({
      notificationID: envio.protocoloExterno,
      description: "Entregue",
      dateDelivery: "03/12/2026 10:15:00",
    });
    await aviso({
      notificationID: envio.protocoloExterno,
      description: "Visualizado (WhatsApp)",
      dateDelivery: "05/12/2026 09:00:00",
    });

    const depois = await db.ato.findUniqueOrThrow({ where: { id: ato.id } });
    expect(depois.dataCienciaSolicitante).toEqual(new Date("2026-12-03T13:15:00Z"));
    expect(
      await db.eventoAto.count({
        where: { atoId: ato.id, descricao: { contains: "Ciência do Interessado Solicitante" } },
      })
    ).toBe(1);
  });

  it("não sobrescreve a data que o operador já informou", async () => {
    const { ato, cartaSolicitante } = await procedimentoComCartas();
    const informada = new Date("2026-12-01T03:00:00Z");
    await db.ato.update({ where: { id: ato.id }, data: { dataCienciaSolicitante: informada } });
    await enviar(ato.id, cartaSolicitante.id, pessoas.solicitante!);
    const envio = await db.envio.findFirstOrThrow({ where: { atoId: ato.id } });
    comprovanteLiberado.add(envio.protocoloExterno!);

    await aviso({
      notificationID: envio.protocoloExterno,
      description: "Entregue",
      dateDelivery: "03/12/2026 10:15:00",
    });

    const depois = await db.ato.findUniqueOrThrow({ where: { id: ato.id } });
    expect(depois.dataCienciaSolicitante).toEqual(informada);
  });

  it("entrega da carta ao Convidado não mexe na ciência do Solicitante", async () => {
    const { ato, cartaConvidado } = await procedimentoComCartas();
    await enviar(ato.id, cartaConvidado.id, pessoas.convidado!);
    const envio = await db.envio.findFirstOrThrow({ where: { atoId: ato.id } });

    await aviso({
      notificationID: envio.protocoloExterno,
      description: "Entregue",
      dateDelivery: "03/12/2026 10:15:00",
    });

    const depois = await db.ato.findUniqueOrThrow({ where: { id: ato.id } });
    expect(depois.dataCienciaSolicitante).toBeNull();
  });

  it("aviso perdido: o botão consulta a AR Online e registra a ciência", async () => {
    const { ato, cartaSolicitante } = await procedimentoComCartas();
    await enviar(ato.id, cartaSolicitante.id, pessoas.solicitante!);
    const envio = await db.envio.findFirstOrThrow({ where: { atoId: ato.id } });
    comprovanteLiberado.add(envio.protocoloExterno!);

    const resposta = await buscarProvaDeEntrega(
      {},
      formulario({ atoId: ato.id, envioId: envio.id })
    );
    expect(resposta).toEqual({ aviso: "Prova de entrega arquivada no procedimento." });
    expect(chamadas.some((c) => c.url.endsWith(`/gw/whatsapp/${envio.protocoloExterno}`))).toBe(true);

    const depois = await db.ato.findUniqueOrThrow({ where: { id: ato.id } });
    expect(depois.dataCienciaSolicitante).toEqual(new Date("2026-12-04T11:30:00Z"));
  });
});

describe("documento único: carta + comprovante num PDF só (pedido do cliente em 12/2026)", () => {
  async function paginasDe(chave: string) {
    const { PDFDocument } = await import("pdf-lib");
    return (await PDFDocument.load(bucket.get(chave)!)).getPageCount();
  }

  it("WhatsApp entregue: gera a carta seguida do comprovante, e mantém os originais", async () => {
    const { ato, cartaSolicitante } = await procedimentoComCartas();
    await enviar(ato.id, cartaSolicitante.id, pessoas.solicitante!);
    const envio = await db.envio.findFirstOrThrow({ where: { atoId: ato.id } });
    comprovanteLiberado.add(envio.protocoloExterno!);

    await aviso({ notificationID: envio.protocoloExterno, description: "Entregue" });

    const depois = await db.envio.findUniqueOrThrow({
      where: { id: envio.id },
      include: { documentoUnico: true, comprovante: true },
    });
    expect(depois.documentoUnico?.tipo).toBe("CARTA_COM_COMPROVANTE");
    expect(depois.documentoUnico?.nomeArquivo).toBe(
      `${cartaSolicitante.codigoVerificacao}-com-comprovante.pdf`
    );
    // carta (2) + comprovante (1)
    expect(await paginasDe(depois.documentoUnico!.chaveStorage)).toBe(3);

    // os originais continuam lá
    expect(await db.documento.findUnique({ where: { id: cartaSolicitante.id } })).not.toBeNull();
    expect(depois.comprovante?.tipo).toBe("COMPROVANTE_ENTREGA");
  });

  it("e-mail entregue: carta seguida do laudo", async () => {
    const { ato, cartaConvidado } = await procedimentoComCartas();
    await enviar(ato.id, cartaConvidado.id, pessoas.convidado!);
    const envio = await db.envio.findFirstOrThrow({ where: { atoId: ato.id } });

    await aviso({ notificationID: envio.protocoloExterno, description: "Entregue" });

    const depois = await db.envio.findUniqueOrThrow({
      where: { id: envio.id },
      include: { documentoUnico: true },
    });
    // carta (2) + laudo (3)
    expect(await paginasDe(depois.documentoUnico!.chaveStorage)).toBe(5);
  });

  it("envio antigo, já com comprovante: o botão gera uma vez só", async () => {
    const { ato, cartaConvidado } = await procedimentoComCartas();
    const laudo = await db.documento.create({
      data: {
        atoId: ato.id,
        tipo: "LAUDO_AR",
        nomeArquivo: "laudo-antigo.pdf",
        chaveStorage: `atos/${ato.id}/LAUDO_AR/laudo-antigo-${MARCA}.pdf`,
        mimeType: "application/pdf",
        tamanhoBytes: 10,
        hashSha256: "hash",
      },
    });
    bucket.set(laudo.chaveStorage, await pdfDePaginas(1));
    const envio = await db.envio.create({
      data: {
        atoId: ato.id,
        documentoId: cartaConvidado.id,
        destinatarioId: pessoas.convidado!,
        canal: "AR_DIGITAL",
        status: "ENTREGUE",
        comprovanteId: laudo.id,
      },
    });

    const campos = formulario({ atoId: ato.id, envioId: envio.id });
    expect(await gerarDocumentoUnicoDoEnvio({}, campos)).toEqual({
      aviso: "Documento único gerado: carta e comprovante num PDF só.",
    });
    expect(await gerarDocumentoUnicoDoEnvio({}, campos)).toEqual({
      aviso: "O documento único deste envio já existe.",
    });
    expect(
      await db.documento.count({ where: { atoId: ato.id, tipo: "CARTA_COM_COMPROVANTE" } })
    ).toBe(1);
  });

  it("comprovante anexado como imagem: recusa com explicação", async () => {
    const { ato, cartaConvidado } = await procedimentoComCartas();
    const foto = await db.documento.create({
      data: {
        atoId: ato.id,
        tipo: "COMPROVANTE_ENTREGA",
        nomeArquivo: "foto.jpg",
        chaveStorage: `atos/${ato.id}/foto-${MARCA}.jpg`,
        mimeType: "image/jpeg",
        tamanhoBytes: 10,
        hashSha256: "hash",
      },
    });
    const envio = await db.envio.create({
      data: {
        atoId: ato.id,
        documentoId: cartaConvidado.id,
        destinatarioId: pessoas.convidado!,
        canal: "ENTREGA_MANUAL",
        comprovanteId: foto.id,
      },
    });

    const resposta = await gerarDocumentoUnicoDoEnvio(
      {},
      formulario({ atoId: ato.id, envioId: envio.id })
    );
    expect(resposta.erro).toMatch(/precisam estar em PDF/);
  });
});
