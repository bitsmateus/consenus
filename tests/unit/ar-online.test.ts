import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TipoDocumento } from "@prisma/client";
import {
  baixarComprovante,
  canaisPossiveis,
  canalDaCarta,
  exigirContatoDoCanal,
  provaDeEntrega,
  montarCorpo,
  ORIENTACAO_PRESENCIAL,
  montarVariaveisDoConvite,
  normalizarTelefone,
  statusIndicaEntrega,
} from "@/lib/ar-online";

const PESSOA = {
  nome: "Marcos Vinícius Tavares",
  email: "marcos@exemplo.com.br",
  telefone: "(11) 99999-8888",
};

beforeEach(() => {
  delete process.env.AR_ONLINE_TEMPLATE_WHATSAPP;
});

describe("telefone para a AR Online", () => {
  it("tira máscara e deixa só dígitos", () => {
    expect(normalizarTelefone("(11) 99999-8888")).toBe("11999998888");
    expect(normalizarTelefone("+55 11 99999-8888")).toBe("5511999998888");
  });

  it("recusa número curto demais para ser telefone", () => {
    expect(normalizarTelefone("99999")).toBeNull();
    expect(normalizarTelefone("")).toBeNull();
    expect(normalizarTelefone(null)).toBeNull();
  });
});

describe("escolha de canal", () => {
  it("sem template configurado, WhatsApp não é oferecido", () => {
    expect(canaisPossiveis(PESSOA)).toEqual(["email"]);
  });

  it("com template configurado, e-mail e WhatsApp saem juntos", () => {
    process.env.AR_ONLINE_TEMPLATE_WHATSAPP = "template-1";
    expect(canaisPossiveis(PESSOA)).toEqual(["email", "whatsapp"]);
  });

  it("sem e-mail e sem telefone válido, não há canal", () => {
    expect(canaisPossiveis({ nome: "Fulano", email: null, telefone: "123" })).toEqual([]);
  });
});

describe("corpo da requisição", () => {
  const base = {
    destinatario: PESSOA,
    assunto: "Carta-Convite — Procedimento 2026.0009",
    conteudoHtml: "<p>Segue a Carta-Convite.</p>",
    referencia: "envio-123",
  };

  it("manda o nosso id como customID, para correlacionar o aviso depois", () => {
    expect(montarCorpo(base).customID).toBe("envio-123");
  });

  it("o PDF vai como anexo em base64", () => {
    const corpo = montarCorpo({
      ...base,
      anexo: { nome: "carta.pdf", conteudo: Buffer.from("conteudo do pdf") },
    });
    expect(corpo.attachments).toEqual([
      { name: "carta.pdf", base64: Buffer.from("conteudo do pdf").toString("base64") },
    ]);
  });

  it("o bloco de WhatsApp só aparece com template, e leva o número sem máscara", () => {
    expect(montarCorpo(base).whatsapp).toBeUndefined();

    process.env.AR_ONLINE_TEMPLATE_WHATSAPP = "template-1";
    const corpo = montarCorpo({ ...base, variaveisDoTemplate: { N_PROCEDIMENTO: "2026.0009" } });
    expect(corpo.whatsapp).toEqual({
      number: "11999998888",
      variables: { template: "template-1", N_PROCEDIMENTO: "2026.0009" },
    });
  });

  it("recusa destinatário sem nenhum contato, em vez de mandar envio vazio", () => {
    expect(() =>
      montarCorpo({ ...base, destinatario: { nome: "Fulano", email: null, telefone: null } })
    ).toThrow(/e-mail nem telefone/);
  });
});

describe("leitura do status", () => {
  it("reconhece entrega nas grafias que a AR Online usa", () => {
    for (const status of ["Entregue", "entregue", "Visualizado", "Lido (acessou o link)"]) {
      expect(statusIndicaEntrega(status), status).toBe(true);
    }
  });

  it("não confunde falha nem trânsito com entrega", () => {
    for (const status of ["Processado", "Enviado", "Falha no Envio/Entrega", "Número inválido"]) {
      expect(statusIndicaEntrega(status), status).toBe(false);
    }
  });

  it("status ausente não é entrega", () => {
    expect(statusIndicaEntrega(null)).toBe(false);
    expect(statusIndicaEntrega("")).toBe(false);
  });
});

describe("variáveis do template de WhatsApp da carta-convite", () => {
  it("usa exatamente os nomes aprovados na AR Online", () => {
    process.env.AR_ONLINE_TEMPLATE_WHATSAPP = "template-novo";
    const variaveis = montarVariaveisDoConvite({
      solicitante: "Maria da Silva",
      convidado: "Banco Exemplo S.A.",
      data: "15/10/2026",
      hora: "14:00",
      presencial: false,
      linkDaReuniao: "https://zoom.us/j/123",
    });
    expect(variaveis).toEqual({
      INSTITUICAO: "Maria da Silva x Banco Exemplo S.A.",
      DATA: "15/10/2026",
      HORA: "14:00",
      LINK_REUNIAO: "https://zoom.us/j/123",
    });

    const corpo = montarCorpo({
      destinatario: PESSOA,
      assunto: "a",
      conteudoHtml: "<p>a</p>",
      referencia: "env-1",
      variaveisDoTemplate: variaveis,
    });
    expect(corpo.whatsapp).toEqual({
      number: "11999998888",
      variables: { template: "template-novo", ...variaveis },
    });
  });

  it("nunca manda variável vazia: sem sala do Zoom, manda consultar a carta", () => {
    const variaveis = montarVariaveisDoConvite({
      solicitante: "Maria da Silva",
      convidado: "Banco Exemplo S.A.",
      data: "15/10/2026",
      hora: "14:00",
      presencial: false,
      linkDaReuniao: null,
    });
    expect(variaveis.LINK_REUNIAO).toMatch(/carta-convite em anexo/);
    expect(Object.values(variaveis).every((v) => v.length > 0)).toBe(true);
  });

  it("sessão presencial manda a orientação de comparecimento, mesmo havendo link", () => {
    const variaveis = montarVariaveisDoConvite({
      solicitante: "Maria da Silva",
      convidado: "Banco Exemplo S.A.",
      data: "15/10/2026",
      hora: "14:00",
      presencial: true,
      linkDaReuniao: "https://zoom.us/j/123",
    });
    expect(variaveis.LINK_REUNIAO).toBe(
      "As orientações para comparecimento e a relação dos documentos necessários constam na carta-convite."
    );
    expect(variaveis.LINK_REUNIAO).toBe(ORIENTACAO_PRESENCIAL);
  });

  it("sessão híbrida continua mandando o link do Zoom", () => {
    const variaveis = montarVariaveisDoConvite({
      solicitante: "Maria da Silva",
      convidado: "Banco Exemplo S.A.",
      data: "15/10/2026",
      hora: "14:00",
      presencial: false,
      linkDaReuniao: "https://zoom.us/j/123",
    });
    expect(variaveis.LINK_REUNIAO).toBe("https://zoom.us/j/123");
  });
});

describe("canal da Carta-Convite (pedido do cliente em 12/2026)", () => {
  it("ao Interessado Solicitante, somente WhatsApp; ao Convidado, somente e-mail", () => {
    expect(canalDaCarta(TipoDocumento.CARTA_CONVITE_SOLICITANTE)).toBe("whatsapp");
    expect(canalDaCarta(TipoDocumento.CARTA_CONVITE_CONVIDADO)).toBe("email");
  });

  it("outros documentos não têm canal fixo", () => {
    expect(canalDaCarta(TipoDocumento.ATA)).toBeNull();
    expect(canalDaCarta(TipoDocumento.TERMO_ACORDO)).toBeNull();
  });

  const base = {
    assunto: "Carta-Convite — Procedimento 2026.0009",
    conteudoHtml: "<p>Segue a Carta-Convite.</p>",
    referencia: "envio-123",
  };

  it("carta ao Solicitante: só o bloco de WhatsApp, sem e-mail, mesmo havendo e-mail no cadastro", () => {
    process.env.AR_ONLINE_TEMPLATE_WHATSAPP = "template-1";
    const corpo = montarCorpo({ ...base, destinatario: PESSOA, canalUnico: "whatsapp" });
    expect(corpo.to).toBeUndefined();
    expect(corpo.whatsapp).toEqual({
      number: "11999998888",
      variables: { template: "template-1" },
    });
    // a AR Online exige estes três mesmo no envio só por WhatsApp
    expect(corpo.nameTo).toBe(PESSOA.nome);
    expect(corpo.subject).toBe(base.assunto);
    expect(corpo.content).toBe(base.conteudoHtml);
  });

  it("carta ao Convidado: só e-mail, mesmo havendo celular e template", () => {
    process.env.AR_ONLINE_TEMPLATE_WHATSAPP = "template-1";
    const corpo = montarCorpo({ ...base, destinatario: PESSOA, canalUnico: "email" });
    expect(corpo.to).toBe(PESSOA.email);
    expect(corpo.whatsapp).toBeUndefined();
  });

  it("sem canal único, segue saindo pelos dois (aviso de cancelamento)", () => {
    process.env.AR_ONLINE_TEMPLATE_WHATSAPP = "template-1";
    const corpo = montarCorpo({ ...base, destinatario: PESSOA });
    expect(corpo.to).toBe(PESSOA.email);
    expect(corpo.whatsapp).toBeDefined();
  });

  it("Solicitante sem celular válido: recusa, em vez de cair no e-mail", () => {
    process.env.AR_ONLINE_TEMPLATE_WHATSAPP = "template-1";
    const semCelular = { ...PESSOA, telefone: "123" };
    expect(() => exigirContatoDoCanal(semCelular, "whatsapp")).toThrow(/celular válido/);
    expect(() =>
      montarCorpo({ ...base, destinatario: semCelular, canalUnico: "whatsapp" })
    ).toThrow(/somente por WhatsApp/);
  });

  it("Solicitante sem template de WhatsApp configurado: recusa", () => {
    expect(() => exigirContatoDoCanal(PESSOA, "whatsapp")).toThrow(/template de WhatsApp/);
  });

  it("Convidado sem e-mail: recusa, em vez de cair no WhatsApp", () => {
    process.env.AR_ONLINE_TEMPLATE_WHATSAPP = "template-1";
    const semEmail = { ...PESSOA, email: null };
    expect(() => exigirContatoDoCanal(semEmail, "email")).toThrow(/não tem e-mail/);
  });
});

describe("prova de entrega", () => {
  it("só WhatsApp: comprovante, porque a AR Online não emite laudo de WhatsApp", () => {
    expect(provaDeEntrega(["whatsapp"])).toBe("comprovante");
  });

  it("com e-mail: laudo, como sempre foi", () => {
    expect(provaDeEntrega(["email"])).toBe("laudo");
    expect(provaDeEntrega(["email", "whatsapp"])).toBe("laudo");
  });

  it("envio antigo, sem canal gravado: laudo", () => {
    expect(provaDeEntrega([])).toBe("laudo");
  });
});

describe("download do comprovante", () => {
  beforeEach(() => {
    process.env.AR_ONLINE_TOKEN = "token-de-teste";
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.AR_ONLINE_TOKEN;
  });

  it("decodifica o PDF do campo content (base64), no caminho sending-proof", async () => {
    const fetchSimulado = vi.fn(async (_url: string | URL | Request) =>
      new Response(JSON.stringify({ content: Buffer.from("%PDF-comprovante").toString("base64") }))
    );
    vi.stubGlobal("fetch", fetchSimulado);

    const pdf = await baixarComprovante("prot-1");
    expect(pdf?.toString()).toBe("%PDF-comprovante");
    expect(String(fetchSimulado.mock.calls[0]![0])).toMatch(/\/gw\/sending-proof\/prot-1$/);
  });

  it("404 é comprovante ainda não liberado, não erro", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            statusCode: 404,
            message: "O comprovante consultado ainda não possui o status final para o Whatsapp",
          }),
          { status: 404 }
        )
      )
    );
    expect(await baixarComprovante("prot-1")).toBeNull();
  });

  it("outro erro da API sobe", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("erro", { status: 500 })));
    await expect(baixarComprovante("prot-1")).rejects.toThrow(/500/);
  });
});
