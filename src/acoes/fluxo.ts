"use server";

import { revalidatePath } from "next/cache";
import {
  DesfechoSessao,
  ItemDaDocumentacao,
  PapelNoAto,
  Prisma,
  StatusAssinatura,
  StatusAto,
  TipoDocumento,
  TipoEvento,
} from "@prisma/client";
import { z } from "zod";
import { registrarAuditoria } from "@/lib/auditoria";
import { configuracaoDoSistema } from "@/lib/configuracao";
import { db } from "@/lib/db";
import { emitirDocumento } from "@/lib/emissao";
import { cancelarNoProvedor, NOME_DO_PROVEDOR } from "@/lib/provedor-de-assinatura";
import { fromZonedTime } from "date-fns-tz";
import { podeCancelarAto } from "@/lib/autorizacao";
import { ErroDeNegocio, FluxoInvalido } from "@/lib/erros";
import { DESFECHOS_COM_ACORDO } from "@/lib/desfechos";
import { cancelarReuniao, remarcarReuniao, videoconferenciaAtiva } from "@/lib/zoom";
import { formatarDiaHora, proximaVagaLivre, validarHorario } from "@/lib/agenda";
import { carregarContextoDaAgenda, travarAgenda } from "@/lib/agenda-db";
import { FUSO, sessaoAntesDaDataMarcada } from "@/lib/prazos";
import { faltamItens } from "@/lib/documentacao";
import { ataJaAssinada, envioAindaAberto } from "@/lib/retificacao";
import { identificarLados } from "@/lib/identificacao-das-partes";
import { exigirAcessoAoAto } from "@/lib/sessao";
import { exigirPermissao, exigirAcessoCompleto } from "@/lib/permissoes";
import { cartaAoConvidado } from "@/documentos/carta-convite";
import { ataDaSessao, type Desfecho } from "@/documentos/ata";
import { termoDeAcordo } from "@/documentos/termo-acordo";
import { formatarRepresentantes, ROTULO_MODALIDADE } from "@/lib/formato";
import { envioAutomaticoAtivo, enviarNotificacao } from "@/lib/ar-online";
import { emailAtivo, enviarEmail } from "@/lib/email";
import {
  destinatariosDoAviso,
  mensagemDeCancelamento,
  variaveisDoCancelamento,
} from "@/lib/aviso-de-cancelamento";

export type EstadoDeFormulario = { erro?: string; aviso?: string };


function descreverModalidade(modalidade: keyof typeof ROTULO_MODALIDADE): string {
  if (modalidade === "VIDEOCONFERENCIA") {
    return "por meio da plataforma oficial de videoconferência da Consensus One";
  }
  if (modalidade === "PRESENCIAL") return "de forma presencial";
  return "de forma híbrida";
}

function formatarData(data: Date | null): string {
  if (!data) return "a designar";
  return new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeZone: FUSO }).format(data);
}

function formatarHora(data: Date | null): string {
  if (!data) return "—";
  return new Intl.DateTimeFormat("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: FUSO,
  }).format(data);
}

const partesDaData = (data: Date) => {
  const fmt = (opcoes: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("pt-BR", { ...opcoes, timeZone: FUSO }).format(data);
  return { dia: fmt({ day: "2-digit" }), mes: fmt({ month: "long" }), ano: fmt({ year: "numeric" }) };
};

/**
 * Passo 3 — conferência item a item.
 *
 * Marca um item como conferido, ou como não aplicável (a procuração só existe
 * "quando aplicável"). Não confirma data: isso é ação separada e explícita.
 */
export async function conferirItem(entrada: FormData): Promise<void> {
  const usuario = await exigirPermissao("CONFERIR_DOCUMENTO");

  const atoId = String(entrada.get("atoId") ?? "");
  const item = String(entrada.get("item") ?? "") as ItemDaDocumentacao;
  const marcar = String(entrada.get("marcar") ?? "");

  if (!atoId || !Object.values(ItemDaDocumentacao).includes(item)) {
    throw new ErroDeNegocio("Item de conferência inválido.");
  }
  await exigirAcessoAoAto(atoId, db);

  const conferido = marcar === "conferido";
  const naoAplicavel = marcar === "nao_aplicavel";

  await db.conferenciaDeDocumento.upsert({
    where: { atoId_item: { atoId, item } },
    update: {
      conferido,
      naoAplicavel,
      conferidoPorId: usuario.id,
      conferidoEm: conferido || naoAplicavel ? new Date() : null,
    },
    create: {
      atoId,
      item,
      conferido,
      naoAplicavel,
      conferidoPorId: usuario.id,
      conferidoEm: conferido || naoAplicavel ? new Date() : null,
    },
  });

  await registrarAuditoria({
    usuarioId: usuario.id,
    acao: "ALTEROU_ATO",
    entidade: "Ato",
    entidadeId: atoId,
    metadados: { conferencia: item, marcar },
  });

  revalidatePath(`/atos/${atoId}`);
}


/**
 * Passo 3 — o OK do operador que EFETIVA a data.
 *
 * docs/02, regra 1: nenhum outro caminho confirma data. E só depois disso a
 * segunda carta pode existir.
 */
export async function confirmarData(entrada: FormData): Promise<void> {
  const usuario = await exigirPermissao("CONFIRMAR_DATA");
  const atoId = String(entrada.get("atoId") ?? "");
  if (!atoId) throw new ErroDeNegocio("Procedimento não informado.");

  await exigirAcessoAoAto(atoId, db);

  const ato = await db.ato.findUnique({
    where: { id: atoId },
    include: { conferencias: true },
  });
  if (!ato) throw new ErroDeNegocio("Procedimento não encontrado.");

  if (ato.status !== StatusAto.AGUARDANDO_DOCUMENTACAO &&
      ato.status !== StatusAto.DOCUMENTACAO_EM_ANALISE) {
    throw new FluxoInvalido(
      "A data só pode ser confirmada enquanto o procedimento aguarda a documentação."
    );
  }
  if (!ato.dataReservada) {
    throw new FluxoInvalido("O procedimento não tem data reservada.");
  }

  const pendentes = faltamItens(ato.conferencias);
  if (pendentes.length > 0) {
    throw new FluxoInvalido(
      `Ainda faltam ${pendentes.length} item(ns) de documentação para conferir. ` +
        "O modelo é explícito: sem a documentação integral, a sessão não é confirmada."
    );
  }

  // É aqui que a agenda entra (pedido do cliente em 14/10): a data reservada
  // na abertura é só D+30 e não ocupou vaga. Se ela ainda serve (dia útil,
  // expediente, com sala livre no horário), vira a data da
  // sessão; senão a sessão vai para a próxima vaga livre depois dela.
  const reservada = ato.dataReservada;
  const { dataEfetivada } = await db.$transaction(async (tx) => {
    await travarAgenda(tx);
    const agenda = await carregarContextoDaAgenda(tx, atoId);
    const problema = validarHorario(reservada, agenda.regras, agenda.extras, agenda.marcadas);
    const efetivada = problema
      ? proximaVagaLivre(reservada, agenda.regras, agenda.extras, agenda.marcadas)
      : reservada;

    await tx.ato.update({
      where: { id: atoId },
      data: {
        status: StatusAto.DATA_CONFIRMADA,
        dataReservada: efetivada,
        dataConfirmada: efetivada,
      },
    });
    await tx.eventoAto.create({
      data: {
        atoId,
        tipo: TipoEvento.DOCUMENTACAO_CONFERIDA,
        descricao: "Documentação conferida item a item pelo operador.",
        usuarioId: usuario.id,
      },
    });
    await tx.eventoAto.create({
      data: {
        atoId,
        tipo: TipoEvento.DATA_CONFIRMADA,
        descricao: problema
          ? `Data da sessão efetivada para ${formatarDiaHora(efetivada)}: a data reservada ` +
            `(${formatarData(reservada)}) não estava livre na agenda. ${problema}`
          : `Data da sessão efetivada para ${formatarData(efetivada)}.`,
        usuarioId: usuario.id,
      },
    });
    return { dataEfetivada: efetivada };
  });

  await registrarAuditoria({
    usuarioId: usuario.id,
    acao: "CONFIRMOU_DATA",
    entidade: "Ato",
    entidadeId: atoId,
    metadados: { data: dataEfetivada.toISOString(), reservada: reservada.toISOString() },
  });

  // a sala do Zoom nasceu na data reservada: se a vaga mudou, ela acompanha
  if (dataEfetivada.getTime() !== reservada.getTime() && ato.idReuniao && videoconferenciaAtiva()) {
    try {
      const config = await configuracaoDoSistema();
      await remarcarReuniao({
        idReuniao: ato.idReuniao,
        quando: dataEfetivada,
        duracaoMinutos: config.duracaoSessaoMinutos,
      });
    } catch (erro) {
      console.error("[zoom] falha ao remarcar a sala na confirmação da data", ato.numero, erro);
      await db.eventoAto.create({
        data: {
          atoId,
          tipo: TipoEvento.OBSERVACAO,
          descricao:
            "A data da sessão mudou, mas não foi possível remarcar a sala no Zoom. Confira o horário da sala antes de emitir a Carta-Convite ao Interessado Convidado.",
          usuarioId: usuario.id,
        },
      });
    }
  }

  revalidatePath(`/atos/${atoId}`);
}

/**
 * Passo 4 — Carta-Convite ao Interessado Convidado.
 *
 * BLOQUEADA até a confirmação da data. docs/02, regra 2: tentar antes é erro de
 * negócio, não erro de validação de formulário.
 */
export async function emitirCartaAoConvidado(entrada: FormData): Promise<void> {
  const usuario = await exigirPermissao("GERAR_CARTA_CONVIDADO");
  const atoId = String(entrada.get("atoId") ?? "");
  if (!atoId) throw new ErroDeNegocio("Procedimento não informado.");

  await exigirAcessoAoAto(atoId, db);

  const ato = await db.ato.findUnique({
    where: { id: atoId },
    include: {
      partes: {
        include: { pessoa: { select: { nome: true, tipoProcurador: true } } },
      },
    },
  });
  if (!ato) throw new ErroDeNegocio("Procedimento não encontrado.");

  if (ato.status !== StatusAto.DATA_CONFIRMADA) {
    throw new FluxoInvalido(
      "A Carta-Convite ao Interessado Convidado só pode ser expedida depois da conferência " +
        "documental e da confirmação da sessão."
    );
  }

  const solicitante = ato.partes.find((p) => p.papel === PapelNoAto.SOLICITANTE);
  const convidado = ato.partes.find((p) => p.papel === PapelNoAto.CONVIDADO);
  if (!solicitante || !convidado) throw new FluxoInvalido("Interessados não vinculados.");

  const procuradorSolicitante = formatarRepresentantes(
    ato.partes
      .filter((p) => p.papel === PapelNoAto.PROCURADOR && p.representaId === solicitante.id)
      .map((p) => p.pessoa)
  );
  const procuradorConvidado = formatarRepresentantes(
    ato.partes
      .filter((p) => p.papel === PapelNoAto.PROCURADOR && p.representaId === convidado.id)
      .map((p) => p.pessoa)
  );

  const config = await configuracaoDoSistema();

  const { codigo } = await emitirDocumento({
    atoId,
    tipo: "CARTA_CONVITE_CONVIDADO",
    pasta: "cartas",
    usuarioId: usuario.id,
    montarHtml: (codigo) =>
      cartaAoConvidado({
        codigo,
        solicitante: solicitante.pessoa.nome,
        convidado: convidado.pessoa.nome,
        procuradorSolicitante,
        procuradorConvidado,
        objeto: ato.objeto,
        dataDaSessao: formatarData(ato.dataConfirmada),
        horaDaSessao: formatarHora(ato.dataConfirmada),
        modalidade: descreverModalidade(ato.modalidade),
        tipoDeModalidade: ato.modalidade,
        localPresencial: ato.localPresencial,
        link: ato.linkVideoconferencia,
        idReuniao: ato.idReuniao,
        senhaReuniao: ato.senhaReuniao,
        prazoDocumentacaoDias: config.prazoDocumentacaoDias,
        horasAvisoModalidade: config.horasAvisoModalidade,
      }),
    aoRegistrar: async (tx, codigo) => {
      await tx.ato.update({
        where: { id: atoId },
        data: { status: StatusAto.CONVIDADO_CONVOCADO },
      });
      await tx.eventoAto.create({
        data: {
          atoId,
          tipo: TipoEvento.CARTA_CONVIDADO_GERADA,
          descricao: `Carta-Convite ao Interessado Convidado emitida sob o código ${codigo}.`,
          usuarioId: usuario.id,
          metadados: { codigo },
        },
      });
    },
  });

  await registrarAuditoria({
    usuarioId: usuario.id,
    acao: "GEROU_DOCUMENTO",
    entidade: "Documento",
    entidadeId: codigo,
    metadados: { atoId, tipo: TipoDocumento.CARTA_CONVITE_CONVIDADO },
  });

  revalidatePath(`/atos/${atoId}`);
}

const sessao = z.object({
  atoId: z.string().min(1),
  horaInicio: z.string().min(1, "Informe a hora de início."),
  horaEncerramento: z.string().min(1, "Informe a hora de encerramento."),
  desfecho: z.nativeEnum(DesfechoSessao),
  motivoPrejudicada: z.string().trim().optional(),
  observacoesSessao: z.string().trim().optional(),
  outrosPresentes: z.string().trim().max(500).optional(),
  // caixa marcada na tela quando a sessão é registrada antes da data marcada
  confirmaAntecipacao: z.string().optional(),
});

/** Situação final do procedimento, conforme o desfecho registrado na ata. */
const STATUS_DO_DESFECHO: Record<DesfechoSessao, StatusAto> = {
  COMPOSICAO_INTEGRAL: StatusAto.COMPOSICAO_INTEGRAL,
  COMPOSICAO_PARCIAL: StatusAto.COMPOSICAO_PARCIAL,
  REDESIGNACAO: StatusAto.REDESIGNADA,
  ENCERRAMENTO_SEM_COMPOSICAO: StatusAto.ENCERRADO_SEM_COMPOSICAO,
  SESSAO_PREJUDICADA: StatusAto.SESSAO_PREJUDICADA,
};

/**
 * Passo 5 — registro da sessão realizada.
 *
 * Grava horários, comparecimento e desfecho. A ata é gerada em seguida, e é
 * obrigatória em qualquer desfecho (docs/02, regra 3).
 */
export async function registrarSessao(
  _anterior: EstadoDeFormulario,
  entrada: FormData
): Promise<EstadoDeFormulario> {
  const usuario = await exigirAcessoCompleto();

  const analise = sessao.safeParse(Object.fromEntries(entrada));
  if (!analise.success) {
    return { erro: analise.error.issues[0]?.message ?? "Dados inválidos." };
  }

  const {
    atoId,
    horaInicio,
    horaEncerramento,
    desfecho,
    motivoPrejudicada,
    observacoesSessao,
    outrosPresentes,
    confirmaAntecipacao,
  } = analise.data;

  try {
    await exigirAcessoAoAto(atoId, db);

    const ato = await db.ato.findUnique({ where: { id: atoId }, include: { partes: true } });
    if (!ato) throw new ErroDeNegocio("Procedimento não encontrado.");

    if (ato.status !== StatusAto.CONVIDADO_CONVOCADO && ato.status !== StatusAto.DATA_CONFIRMADA) {
      throw new FluxoInvalido(
        "A sessão só pode ser registrada depois de a data ser confirmada e o Interessado Convidado convocado."
      );
    }
    if (desfecho === DesfechoSessao.SESSAO_PREJUDICADA && !motivoPrejudicada) {
      throw new FluxoInvalido("Sessão prejudicada exige o registro do motivo.");
    }

    // Registrar antes da data marcada é permitido — sessão antecipada de comum
    // acordo existe —, mas nunca por descuido: o registro lavra ata e libera os
    // documentos ao Interessado. A tela pede a confirmação; a checagem é aqui,
    // porque esconder a caixa no navegador não é controle de nada.
    const antecipada = sessaoAntesDaDataMarcada(ato.dataConfirmada ?? ato.dataReservada);
    if (antecipada && !confirmaAntecipacao) {
      throw new FluxoInvalido(
        "Esta sessão está marcada para " +
          formatarData(ato.dataConfirmada ?? ato.dataReservada) +
          ", que ainda não chegou. Confirme na tela que ela foi mesmo realizada antes da data."
      );
    }

    const base = ato.dataConfirmada ?? ato.dataReservada ?? new Date();
    const emData = (hora: string) => {
      const [h, m] = hora.split(":").map(Number);
      const data = new Date(base);
      data.setHours(h ?? 0, m ?? 0, 0, 0);
      return data;
    };

    // comparecimento veio como uma caixa por parte
    const presentes = entrada.getAll("presente").map(String);

    await db.$transaction(async (tx) => {
      await tx.ato.update({
        where: { id: atoId },
        data: {
          status: StatusAto.SESSAO_REALIZADA,
          horaInicio: emData(horaInicio),
          horaEncerramento: emData(horaEncerramento),
          desfecho,
          motivoPrejudicada: motivoPrejudicada || null,
          observacoesSessao: observacoesSessao || null,
          outrosPresentes: outrosPresentes || null,
        },
      });

      for (const parte of ato.partes) {
        await tx.parteDoAto.update({
          where: { id: parte.id },
          data: { compareceu: presentes.includes(parte.id) },
        });
      }

      await tx.eventoAto.create({
        data: {
          atoId,
          tipo: TipoEvento.SESSAO_REALIZADA,
          descricao:
            `Sessão Privada de Conciliação realizada. Desfecho registrado: ${desfecho}.` +
            (antecipada
              ? ` Registrada antes da data marcada, ${formatarData(ato.dataConfirmada ?? ato.dataReservada)}.`
              : ""),
          usuarioId: usuario.id,
          metadados: { desfecho, antecipada },
        },
      });
    });

    await registrarAuditoria({
      usuarioId: usuario.id,
      acao: "ALTEROU_ATO",
      entidade: "Ato",
      entidadeId: atoId,
      metadados: { evento: "SESSAO_REALIZADA", desfecho, antecipada },
    });

    revalidatePath(`/atos/${atoId}`);
    return { aviso: "Sessão registrada. Agora lavre a ata." };
  } catch (erro) {
    if (erro instanceof ErroDeNegocio) return { erro: erro.message };
    throw erro;
  }
}

/** Os dados do procedimento que a ata imprime. Igual na ata original e na retificada. */
async function carregarParaAta(atoId: string) {
  const ato = await db.ato.findUnique({
    where: { id: atoId },
    include: {
      partes: {
        include: {
          pessoa: { select: { nome: true, documento: true, oab: true, registroConciliador: true } },
        },
      },
      documentos: {
        where: { tipo: TipoDocumento.ATA },
        orderBy: { criadoEm: "desc" },
        include: {
          emAssinatura: {
            select: { status: true, jaAssinaram: true, identificadorExterno: true, provedor: true },
          },
        },
      },
    },
  });
  if (!ato) throw new ErroDeNegocio("Procedimento não encontrado.");
  if (!ato.desfecho || !ato.horaInicio) {
    throw new FluxoInvalido("Registre a sessão antes de lavrar a ata.");
  }
  // A ata leva o nome e a linha de assinatura do Conciliador; sem ele
  // vinculado, sairia sem ambos (relato do cliente em 26/10).
  const conciliador = ato.partes.find((p) => p.papel === PapelNoAto.CONCILIADOR);
  if (!conciliador) {
    throw new FluxoInvalido(
      "Vincule o Conciliador ao procedimento antes de lavrar a ata. Ela leva o nome dele " +
        "e a linha de assinatura."
    );
  }
  // A ata precisa constar o número de registro do conciliador (pedido do
  // cliente em 08/12/2026); sem ele no cadastro, sairia incompleta.
  if (!conciliador.pessoa.registroConciliador) {
    throw new FluxoInvalido(
      `Informe o número de registro do Conciliador (${conciliador.pessoa.nome}) no cadastro ` +
        "dele antes de lavrar a ata. O registro consta da ata, junto da assinatura."
    );
  }
  return ato;
}

type AtoParaAta = Awaited<ReturnType<typeof carregarParaAta>>;

/** Emite o PDF da ata a partir do que está gravado no procedimento. */
async function emitirAta(
  ato: AtoParaAta,
  usuarioId: string,
  aoRegistrar: (tx: Prisma.TransactionClient, codigo: string, documentoId: string) => Promise<void>
) {
  const solicitante = ato.partes.find((p) => p.papel === PapelNoAto.SOLICITANTE);
  const convidado = ato.partes.find((p) => p.papel === PapelNoAto.CONVIDADO);
  const conciliador = ato.partes.find((p) => p.papel === PapelNoAto.CONCILIADOR);
  const { dia, mes, ano } = partesDaData(ato.horaInicio!);

  return emitirDocumento({
    atoId: ato.id,
    tipo: "ATA",
    pasta: "ata",
    usuarioId,
    montarHtml: (codigo) =>
      ataDaSessao({
        codigo,
        solicitante: solicitante?.pessoa.nome ?? "—",
        convidado: convidado?.pessoa.nome ?? "—",
        objeto: ato.objeto,
        dia,
        mes,
        ano,
        horaInicio: formatarHora(ato.horaInicio),
        horaVerificacao: formatarHora(ato.horaInicio),
        horaEncerramento: formatarHora(ato.horaEncerramento),
        modalidade: ROTULO_MODALIDADE[ato.modalidade],
        presentes: [
          ...ato.partes.filter((p) => p.compareceu).map((p) => p.pessoa.nome),
          // quem participou sem estar vinculado ao procedimento: preposto,
          // contador, intérprete. Vai na mesma lista, que é o que a Ata prova.
          ...(ato.outrosPresentes ?? "")
            .split(",")
            .map((nome) => nome.trim())
            .filter(Boolean),
        ],
        ausentes: ato.partes.filter((p) => p.compareceu === false).map((p) => p.pessoa.nome),
        desfecho: ato.desfecho as Desfecho,
        motivoPrejudicada: ato.motivoPrejudicada,
        observacoes: ato.observacoesSessao,
        conciliador: conciliador?.pessoa.nome ?? null,
        registroConciliador: conciliador?.pessoa.registroConciliador ?? null,
        identificacao: identificarLados(ato.partes),
      }),
    aoRegistrar,
  });
}

/**
 * Lavra a ata. Obrigatória em toda sessão, qualquer que seja o desfecho.
 *
 * Devolve o erro de negócio em vez de lançá-lo: exceção lançada de Server
 * Action chega à tela, em produção, como "Não foi possível abrir esta tela" e
 * um código — o operador não fica sabendo o que falta (relato do cliente em
 * 09/12/2026, quando passou a ser exigido o registro do conciliador).
 */
export async function gerarAta(
  _anterior: EstadoDeFormulario,
  entrada: FormData
): Promise<EstadoDeFormulario> {
  const usuario = await exigirAcessoCompleto();
  const atoId = String(entrada.get("atoId") ?? "");
  if (!atoId) return { erro: "Procedimento não informado." };

  try {
    await lavrarAta(atoId, usuario.id);
  } catch (erro) {
    if (erro instanceof ErroDeNegocio) return { erro: erro.message };
    throw erro;
  }

  revalidatePath(`/atos/${atoId}`);
  return { aviso: "Ata lavrada." };
}

/** O trabalho de gerarAta(); lança ErroDeNegocio quando a ata não pode sair. */
async function lavrarAta(atoId: string, usuarioId: string) {
  await exigirAcessoAoAto(atoId, db);

  const ato = await carregarParaAta(atoId);
  // a retificação tem caminho próprio, que guarda a ata anterior
  if (ato.documentos.length > 0) {
    throw new FluxoInvalido("A ata deste procedimento já foi lavrada.");
  }
  const desfechoRegistrado = ato.desfecho!;

  const { codigo } = await emitirAta(ato, usuarioId, async (tx, codigo) => {
    await tx.ato.update({
      where: { id: atoId },
      data: { status: STATUS_DO_DESFECHO[desfechoRegistrado] },
    });
    await tx.eventoAto.create({
      data: {
        atoId,
        tipo: TipoEvento.ATA_GERADA,
        descricao: `Ata de Sessão lavrada sob o código ${codigo}.`,
        usuarioId,
        metadados: { codigo, desfecho: desfechoRegistrado },
      },
    });
  });

  await registrarAuditoria({
    usuarioId,
    acao: "GEROU_DOCUMENTO",
    entidade: "Documento",
    entidadeId: codigo,
    metadados: { atoId, tipo: TipoDocumento.ATA },
  });
}

const retificacao = z.object({
  atoId: z.string().min(1),
  motivoRetificacao: z
    .string()
    .trim()
    .min(5, "Explique o que está sendo corrigido.")
    .max(500, "O motivo cabe em 500 caracteres."),
  horaInicio: z.string().regex(/^\d{2}:\d{2}$/, "Informe a hora de início."),
  horaEncerramento: z.string().regex(/^\d{2}:\d{2}$/, "Informe a hora de encerramento."),
  motivoPrejudicada: z.string().trim().optional(),
  observacoesSessao: z.string().trim().optional(),
  outrosPresentes: z.string().trim().max(500).optional(),
});

/** "HH:MM" no dia da sessão, em horário de São Paulo. */
function naDataDaSessao(base: Date, hora: string): Date {
  const dia = new Intl.DateTimeFormat("sv-SE", { timeZone: FUSO }).format(base);
  return fromZonedTime(`${dia}T${hora}:00`, FUSO);
}

/**
 * Retifica a ata — pedido do cliente em 29/10, para erro de digitação.
 *
 * Regras combinadas com o cliente:
 *  - só ata que ninguém assinou ainda;
 *  - quem pode lavrar a ata pode retificá-la;
 *  - o desfecho não muda: retificação corrige texto, não o resultado;
 *  - sai uma ata NOVA, com código novo. A anterior não é apagada nem
 *    alterada: fica no repositório apontando para a nova, e a página de
 *    verificação passa a dizer que ela foi substituída.
 *
 * Se a ata anterior estava na D4Sign esperando assinaturas, o envio lá é
 * cancelado, para ninguém assinar a versão errada.
 */
export async function retificarAta(
  _anterior: EstadoDeFormulario,
  entrada: FormData
): Promise<EstadoDeFormulario> {
  const usuario = await exigirAcessoCompleto();

  const analise = retificacao.safeParse(Object.fromEntries(entrada));
  if (!analise.success) {
    return { erro: analise.error.issues[0]?.message ?? "Dados inválidos." };
  }
  const dados = analise.data;
  const atoId = dados.atoId;
  const presentes = entrada.getAll("presente").map(String);

  try {
    await exigirAcessoAoAto(atoId, db);
    const antes = await carregarParaAta(atoId);

    const vigente = antes.documentos.find((d) => !d.substituidoPorId);
    if (!vigente) throw new FluxoInvalido("Este procedimento ainda não tem ata para retificar.");
    if (ataJaAssinada(vigente.emAssinatura)) {
      throw new FluxoInvalido(
        "Esta ata já recebeu assinatura e não pode mais ser retificada."
      );
    }
    if (antes.desfecho === DesfechoSessao.SESSAO_PREJUDICADA && !dados.motivoPrejudicada) {
      throw new FluxoInvalido("Sessão prejudicada exige o registro do motivo.");
    }

    const inicio = naDataDaSessao(antes.horaInicio!, dados.horaInicio);
    const encerramento = naDataDaSessao(antes.horaInicio!, dados.horaEncerramento);
    if (encerramento.getTime() < inicio.getTime()) {
      throw new FluxoInvalido("O encerramento não pode ser antes do início.");
    }

    await db.$transaction(async (tx) => {
      await tx.ato.update({
        where: { id: atoId },
        data: {
          horaInicio: inicio,
          horaEncerramento: encerramento,
          motivoPrejudicada: dados.motivoPrejudicada || null,
          observacoesSessao: dados.observacoesSessao || null,
          outrosPresentes: dados.outrosPresentes || null,
        },
      });
      for (const parte of antes.partes) {
        await tx.parteDoAto.update({
          where: { id: parte.id },
          data: { compareceu: presentes.includes(parte.id) },
        });
      }
    });

    const ato = await carregarParaAta(atoId);
    const assinaturaPendente = envioAindaAberto(vigente.emAssinatura) ? vigente.emAssinatura : null;

    const { codigo } = await emitirAta(ato, usuario.id, async (tx, codigo, novoId) => {
      // condicional no próprio UPDATE: duas retificações simultâneas não
      // conseguem substituir a mesma ata duas vezes
      const marcada = await tx.documento.updateMany({
        where: { id: vigente.id, substituidoPorId: null },
        data: { substituidoPorId: novoId, substituidoEm: new Date() },
      });
      if (marcada.count !== 1) {
        throw new FluxoInvalido("Esta ata acabou de ser retificada por outra pessoa. Atualize a página.");
      }
      if (assinaturaPendente) {
        await tx.operacaoAssinatura.update({
          where: { documentoId: vigente.id },
          data: { status: StatusAssinatura.CANCELADA },
        });
      }
      await tx.eventoAto.create({
        data: {
          atoId,
          tipo: TipoEvento.ATA_GERADA,
          descricao:
            `Ata retificada: ${codigo} substitui ${vigente.codigoVerificacao}. ` +
            `Motivo: ${dados.motivoRetificacao}`,
          usuarioId: usuario.id,
          metadados: { codigo, substitui: vigente.codigoVerificacao, motivo: dados.motivoRetificacao },
        },
      });
    });

    await registrarAuditoria({
      usuarioId: usuario.id,
      acao: "GEROU_DOCUMENTO",
      entidade: "Documento",
      entidadeId: codigo,
      metadados: {
        atoId,
        tipo: TipoDocumento.ATA,
        retificacao: true,
        substitui: vigente.codigoVerificacao,
        motivo: dados.motivoRetificacao,
      },
    });

    // fora da transação: é chamada externa. Se falhar, o envio antigo segue
    // aberto lá, e a linha do tempo diz o que fazer
    if (assinaturaPendente) {
      const plataforma = NOME_DO_PROVEDOR[assinaturaPendente.provedor];
      let cancelado = false;
      try {
        cancelado = await cancelarNoProvedor(
          assinaturaPendente,
          `Ata retificada: substituída pela ${codigo}.`
        );
      } catch (erro) {
        console.error(`[assinatura] falha ao cancelar a ata retificada na ${plataforma}`, erro);
      }
      if (!cancelado) {
        await db.eventoAto.create({
          data: {
            atoId,
            tipo: TipoEvento.OBSERVACAO,
            descricao: `Não foi possível cancelar na ${plataforma} o envio da ata ${vigente.codigoVerificacao}. Cancele pelo painel deles, para ninguém assinar a versão substituída.`,
            usuarioId: usuario.id,
          },
        });
      }
    }

    revalidatePath(`/atos/${atoId}`);
    return { aviso: `Ata retificada. A nova ata é a ${codigo}.` };
  } catch (erro) {
    if (erro instanceof ErroDeNegocio) return { erro: erro.message };
    throw erro;
  }
}

const termo = z.object({
  atoId: z.string().min(1),
  objetoDoAcordo: z.string().trim().min(10, "Descreva o objeto do acordo."),
  obrigacoesPrimeiraParte: z.string().trim().min(5, "Descreva as obrigações da primeira parte."),
  obrigacoesSegundaParte: z.string().trim().min(5, "Descreva as obrigações da segunda parte."),
  condicoesEspecificas: z.string().trim().optional(),
  prazosDeCumprimento: z.string().trim().optional(),
  formaDeCumprimento: z.string().trim().optional(),
  formaDePagamento: z.string().trim().optional(),
  demaisCondicoes: z.string().trim().optional(),
});

/**
 * Termo de Acordo — opcional, e só quando houve composição.
 *
 * Salva os campos livres e emite o documento. Inadimplemento, confidencialidade,
 * força executiva e quitação não passam por aqui: são texto fixo do modelo,
 * travados na interface (docs/09, item 9).
 */
export async function gerarTermoDeAcordo(
  _anterior: EstadoDeFormulario,
  entrada: FormData
): Promise<EstadoDeFormulario> {
  const usuario = await exigirAcessoCompleto();

  const analise = termo.safeParse(Object.fromEntries(entrada));
  if (!analise.success) {
    return { erro: analise.error.issues[0]?.message ?? "Dados inválidos." };
  }

  const { atoId, ...campos } = analise.data;

  try {
    await exigirAcessoAoAto(atoId, db);

    const ato = await db.ato.findUnique({
      where: { id: atoId },
      include: {
        partes: {
          include: { pessoa: { select: { nome: true, cidade: true, documento: true, oab: true } } },
        },
        documentos: { select: { tipo: true } },
      },
    });
    if (!ato) throw new ErroDeNegocio("Procedimento não encontrado.");

    if (!ato.desfecho || !DESFECHOS_COM_ACORDO.includes(ato.desfecho)) {
      throw new FluxoInvalido(
        "O Termo de Acordo só existe quando a sessão terminou em composição, integral ou parcial."
      );
    }
    if (ato.documentos.some((d) => d.tipo === TipoDocumento.TERMO_ACORDO)) {
      throw new FluxoInvalido("O Termo de Acordo deste procedimento já foi emitido.");
    }

    const solicitante = ato.partes.find((p) => p.papel === PapelNoAto.SOLICITANTE);
    const convidado = ato.partes.find((p) => p.papel === PapelNoAto.CONVIDADO);
    const conciliador = ato.partes.find((p) => p.papel === PapelNoAto.CONCILIADOR);
    const { dia, mes, ano } = partesDaData(new Date());

    await db.termoDeAcordo.upsert({
      where: { atoId },
      update: { ...campos, criadoPorId: usuario.id },
      create: { atoId, ...campos, criadoPorId: usuario.id },
    });

    const { codigo } = await emitirDocumento({
      atoId,
      tipo: "TERMO_ACORDO",
      pasta: "termo",
      usuarioId: usuario.id,
      montarHtml: (codigo) =>
        termoDeAcordo({
          codigo,
          primeiraParte: solicitante?.pessoa.nome ?? "—",
          segundaParte: convidado?.pessoa.nome ?? "—",
          cidade: solicitante?.pessoa.cidade ?? "Mogi das Cruzes",
          dia,
          mes,
          ano,
          conciliador: conciliador?.pessoa.nome ?? null,
          identificacao: identificarLados(ato.partes),
          objetoDoAcordo: campos.objetoDoAcordo,
          obrigacoesPrimeiraParte: campos.obrigacoesPrimeiraParte,
          obrigacoesSegundaParte: campos.obrigacoesSegundaParte,
          condicoesEspecificas: campos.condicoesEspecificas ?? null,
          prazosDeCumprimento: campos.prazosDeCumprimento ?? null,
          formaDeCumprimento: campos.formaDeCumprimento ?? null,
          formaDePagamento: campos.formaDePagamento ?? null,
          demaisCondicoes: campos.demaisCondicoes ?? null,
        }),
      aoRegistrar: async (tx, codigo) => {
        await tx.eventoAto.create({
          data: {
            atoId,
            tipo: TipoEvento.TERMO_GERADO,
            descricao: `Termo de Acordo emitido sob o código ${codigo}.`,
            usuarioId: usuario.id,
            metadados: { codigo },
          },
        });
      },
    });

    await registrarAuditoria({
      usuarioId: usuario.id,
      acao: "GEROU_DOCUMENTO",
      entidade: "Documento",
      entidadeId: codigo,
      metadados: { atoId, tipo: TipoDocumento.TERMO_ACORDO },
    });

    revalidatePath(`/atos/${atoId}`);
    return { aviso: "Termo de Acordo emitido." };
  } catch (erro) {
    if (erro instanceof ErroDeNegocio) return { erro: erro.message };
    throw erro;
  }
}

/**
 * Encerramento administrativo por falta de documentação.
 *
 * O próprio modelo prevê: "O não encaminhamento integral dos documentos no prazo
 * estabelecido impedirá a confirmação da sessão e a expedição da Carta-Convite ao
 * Interessado Convidado, podendo acarretar o encerramento administrativo do
 * cadastro." Ver docs/09, item 7.
 */
export async function cancelarAto(entrada: FormData): Promise<void> {
  const usuario = await exigirAcessoCompleto();

  const atoId = String(entrada.get("atoId") ?? "");
  const motivo = String(entrada.get("motivo") ?? "").trim();
  if (!atoId) throw new ErroDeNegocio("Procedimento não informado.");
  if (motivo.length < 5) throw new ErroDeNegocio("Descreva o motivo do encerramento.");

  await exigirAcessoAoAto(atoId, db);

  const ato = await db.ato.findUnique({
    where: { id: atoId },
    select: { status: true, idReuniao: true },
  });
  if (!ato) throw new ErroDeNegocio("Procedimento não encontrado.");
  if (!podeCancelarAto(ato.status)) {
    throw new FluxoInvalido(
      "Este procedimento não pode mais ser cancelado: a Carta-Convite ao Interessado Convidado já foi expedida."
    );
  }

  await db.$transaction(async (tx) => {
    await tx.ato.update({ where: { id: atoId }, data: { status: StatusAto.CANCELADO } });
    await tx.eventoAto.create({
      data: {
        atoId,
        tipo: TipoEvento.ATO_CANCELADO,
        descricao: `Encerramento administrativo do cadastro: ${motivo}`,
        usuarioId: usuario.id,
      },
    });
  });

  await registrarAuditoria({
    usuarioId: usuario.id,
    acao: "ALTEROU_ATO",
    entidade: "Ato",
    entidadeId: atoId,
    metadados: { evento: "CANCELADO", motivo },
  });

  // Sala órfã no Zoom é convite aberto para uma sessão que não vai acontecer.
  // Falhar aqui não desfaz o encerramento, que já está registrado.
  if (ato.idReuniao && videoconferenciaAtiva()) {
    try {
      await cancelarReuniao(ato.idReuniao);
    } catch (erro) {
      console.error("[zoom] falha ao cancelar a reunião", ato.idReuniao, erro);
    }
  }

  await avisarCancelamento(atoId);

  revalidatePath(`/atos/${atoId}`);
}

/**
 * Avisa do cancelamento cada pessoa que recebeu Carta-Convite do procedimento.
 *
 * Sai pela AR Online quando ela está ligada (fica o comprovante, como na
 * carta) e, sem ela, pelo SMTP da câmara. O resultado de cada aviso entra no
 * histórico do procedimento, para o operador saber quem foi e quem não foi
 * avisado. Nunca lança: o encerramento já está gravado e não pode ser
 * desfeito por falha de terceiro.
 */
async function avisarCancelamento(atoId: string): Promise<void> {
  try {
    const [ato, envios, config] = await Promise.all([
      db.ato.findUnique({
        where: { id: atoId },
        select: {
          numero: true,
          dataReservada: true,
          dataConfirmada: true,
          partes: {
            where: { papel: { in: [PapelNoAto.SOLICITANTE, PapelNoAto.CONVIDADO] } },
            select: { papel: true, pessoa: { select: { nome: true } } },
          },
        },
      }),
      db.envio.findMany({
        where: { atoId },
        orderBy: { criadoEm: "asc" },
        select: {
          destinatario: { select: { id: true, nome: true, email: true, telefone: true } },
        },
      }),
      configuracaoDoSistema(),
    ]);
    if (!ato) return;

    const destinatarios = destinatariosDoAviso(envios);
    if (destinatarios.length === 0) return;

    const pelaArOnline = envioAutomaticoAtivo();
    const peloEmail = !pelaArOnline && emailAtivo();
    if (!pelaArOnline && !peloEmail) {
      await anotar(
        atoId,
        "Nenhum canal automático configurado: avise do cancelamento, por fora, quem recebeu Carta-Convite."
      );
      return;
    }

    const dataDaSessao = ato.dataConfirmada ?? ato.dataReservada;
    const nomeDaParte = (papel: PapelNoAto) =>
      ato.partes.find((p) => p.papel === papel)?.pessoa.nome ?? "—";

    for (const pessoa of destinatarios) {
      const mensagem = mensagemDeCancelamento({
        nomeDestinatario: pessoa.nome,
        numeroDoAto: ato.numero,
        nomeCamara: config.nomeCamara,
        dataDaSessao,
      });

      try {
        if (pelaArOnline) {
          if (!pessoa.email && !process.env.AR_ONLINE_TEMPLATE_WHATSAPP_CANCELAMENTO) {
            await anotar(atoId, `${pessoa.nome} não tem e-mail cadastrado: avise do cancelamento por fora.`);
            continue;
          }
          const { protocolo, canais } = await enviarNotificacao({
            destinatario: pessoa,
            assunto: mensagem.assunto,
            conteudoHtml: mensagem.html,
            referencia: `cancelamento-${atoId}-${pessoa.id}`,
            templateWhatsapp: process.env.AR_ONLINE_TEMPLATE_WHATSAPP_CANCELAMENTO ?? "",
            variaveisDoTemplate: variaveisDoCancelamento({
              solicitante: nomeDaParte(PapelNoAto.SOLICITANTE),
              convidado: nomeDaParte(PapelNoAto.CONVIDADO),
              dataDaSessao,
            }),
          });
          await anotar(
            atoId,
            `Aviso de cancelamento enviado a ${pessoa.nome} pela AR Online (${canais.join(" e ")}), protocolo ${protocolo}.`
          );
        } else {
          if (!pessoa.email) {
            await anotar(atoId, `${pessoa.nome} não tem e-mail cadastrado: avise do cancelamento por fora.`);
            continue;
          }
          await enviarEmail({ para: pessoa.email, ...mensagem });
          await anotar(atoId, `Aviso de cancelamento enviado a ${pessoa.nome} por e-mail.`);
        }
      } catch (erro) {
        console.error("[cancelamento] falha ao avisar", atoId, pessoa.id, erro);
        await anotar(
          atoId,
          `Não foi possível enviar o aviso de cancelamento a ${pessoa.nome}. Avise por fora.`
        );
      }
    }
  } catch (erro) {
    console.error("[cancelamento] falha ao preparar os avisos", atoId, erro);
  }
}

async function anotar(atoId: string, descricao: string): Promise<void> {
  await db.eventoAto.create({ data: { atoId, tipo: TipoEvento.OBSERVACAO, descricao } });
}
