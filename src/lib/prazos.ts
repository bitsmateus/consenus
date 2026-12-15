/**
 * Cálculo dos prazos do ato.
 * Os valores padrão vêm de ConfiguracaoSistema — nunca fixe número aqui.
 * Fuso: America/Sao_Paulo, sempre.
 */
import { addDays, differenceInCalendarDays, startOfDay } from "date-fns";
import { toZonedTime, fromZonedTime } from "date-fns-tz";
import { ErroDeNegocio } from "./erros";

export const FUSO = "America/Sao_Paulo";

/**
 * Início do dia informado, no fuso da câmara — para filtros de tela por
 * intervalo de data. `undefined` quando a entrada não é uma data válida:
 * filtro opcional que ignora entrada ruim, e não uma regra de negócio que
 * precise barrar com `ErroDeNegocio`.
 */
export function inicioDoDiaOuIndefinido(data: string | undefined): Date | undefined {
  if (!data || !/^\d{4}-\d{2}-\d{2}$/.test(data)) return undefined;
  const convertido = fromZonedTime(`${data}T00:00:00`, FUSO);
  return Number.isNaN(convertido.getTime()) ? undefined : convertido;
}

/** Dia de calendário ("AAAA-MM-DD") em São Paulo — o formato dos filtros de data. */
export function diaEmSaoPaulo(referencia = new Date()): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: FUSO }).format(referencia);
}

/** Soma dias a um "AAAA-MM-DD", sem passar por fuso (é aritmética de calendário). */
export function somarDiasAoDia(dia: string, dias: number): string {
  const [ano, mes, d] = dia.split("-").map(Number);
  return new Date(Date.UTC(ano!, mes! - 1, d! + dias)).toISOString().slice(0, 10);
}

export function agoraEmSaoPaulo(): Date {
  return toZonedTime(new Date(), FUSO);
}

/**
 * Data provisória da sessão: D+N a partir da criação do ato, no horário
 * padrão da câmara.
 *
 * O horário existe por dois motivos. A Carta-Convite anuncia "às HH:MM horas",
 * e sem hora definida ela saía dizendo "às 00:00 horas". E a reunião do Zoom
 * precisa de um instante para ser agendada, não de um dia.
 *
 * Vem da configuração, nunca fixo no código (CLAUDE.md, regra 12).
 */
export function calcularDataDaSessao(
  criadoEm: Date,
  diasAteSessao: number,
  horaDaSessao = "14:00"
): Date {
  const dia = startOfDay(addDays(toZonedTime(criadoEm, FUSO), diasAteSessao));
  const [hora, minuto] = horaDaSessao.split(":").map(Number);
  dia.setHours(hora ?? 0, minuto ?? 0, 0, 0);
  return fromZonedTime(dia, FUSO);
}

/**
 * Prazo final para o Interessado Solicitante enviar a documentação.
 *
 * ⚠️ O marco é o **recebimento** da carta, não a emissão. A Carta-Convite diz:
 * "no prazo de até 15 (quinze) dias, contados do recebimento desta
 * comunicação". Enquanto a ciência não estiver registrada, quem chama passa a
 * data de emissão e o resultado é PROVISÓRIO — ver prazoEhProvisorio().
 *
 * @param dataDeCiencia data do recebimento; na falta dela, a da emissão
 */
export function calcularPrazoDocumentacao(dataDeCiencia: Date, prazoEmDias: number): Date {
  return fromZonedTime(startOfDay(addDays(toZonedTime(dataDeCiencia, FUSO), prazoEmDias)), FUSO);
}

export type SituacaoDoPrazo = "no_prazo" | "vence_em_breve" | "vencido";

/** Usado para colorir o status na interface. "Em breve" = 3 dias ou menos. */
export function situacaoDoPrazo(prazoFinal: Date, referencia = new Date()): SituacaoDoPrazo {
  const dias = differenceInCalendarDays(toZonedTime(prazoFinal, FUSO), toZonedTime(referencia, FUSO));
  if (dias < 0) return "vencido";
  if (dias <= 3) return "vence_em_breve";
  return "no_prazo";
}

export function diasRestantes(prazoFinal: Date, referencia = new Date()): number {
  return differenceInCalendarDays(toZonedTime(prazoFinal, FUSO), toZonedTime(referencia, FUSO));
}

/**
 * A data marcada para a sessão ainda não chegou.
 *
 * Registrar a sessão não espera a data — e não deve mesmo, porque sessão
 * antecipada de comum acordo existe. Mas registrar por engano a sessão de um
 * procedimento que só ocorre semanas depois lavra ata de algo que não houve e
 * libera os documentos ao Interessado antes da hora. Daí o aviso.
 *
 * Compara por dia de calendário no fuso da câmara: registrar no próprio dia da
 * sessão é o caso normal e não dispara nada, mesmo que o horário informado
 * seja anterior ao relógio.
 */
export function sessaoAntesDaDataMarcada(
  dataDaSessao: Date | null | undefined,
  referencia = new Date()
): boolean {
  if (!dataDaSessao) return false;
  return diasRestantes(dataDaSessao, referencia) > 0;
}

/**
 * Um prazo contado da emissão é provisório: o marco real é o recebimento, que
 * só se conhece quando o laudo de AR chega. Prazo provisório não pode
 * fundamentar o encerramento administrativo do cadastro (docs/08).
 */
export function prazoEhProvisorio(dataCienciaSolicitante: Date | null | undefined): boolean {
  return !dataCienciaSolicitante;
}

/**
 * Lê a data de recebimento que o operador copia do laudo de AR.
 *
 * Chega como "AAAA-MM-DD" de um <input type="date"> e é interpretada no fuso
 * de São Paulo — sem isso, um recebimento de 1º de março viraria 28 de
 * fevereiro para quem lê em UTC, e o prazo sairia um dia curto.
 */
export function interpretarDataDeCiencia(entrada: string, agora = new Date()): Date {
  const limpo = entrada.trim();
  if (!limpo) {
    throw new ErroDeNegocio("Informe a data de recebimento que consta no laudo de AR.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(limpo)) {
    throw new ErroDeNegocio("Data de recebimento inválida.");
  }

  const data = fromZonedTime(`${limpo}T00:00:00`, FUSO);
  if (Number.isNaN(data.getTime())) {
    throw new ErroDeNegocio("Data de recebimento inválida.");
  }

  // recebimento no futuro é erro de digitação, e adiaria o prazo indevidamente
  if (differenceInCalendarDays(toZonedTime(data, FUSO), toZonedTime(agora, FUSO)) > 0) {
    throw new ErroDeNegocio("A data de recebimento não pode estar no futuro.");
  }

  return data;
}

/**
 * Lê a data de entrega que a AR Online manda no aviso e na consulta de status.
 *
 * Vem como "DD/MM/AAAA HH:MM:SS", no horário de Brasília (docs da AR Online);
 * o aviso v2 também pode trazer ISO 8601. Devolve null quando não reconhece:
 * quem chama decide o que usar no lugar, em vez de gravar data inventada.
 */
export function interpretarDataDaArOnline(texto: string | null | undefined): Date | null {
  const limpo = (texto ?? "").trim();
  if (!limpo) return null;

  const br = limpo.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (br) {
    const [, dia, mes, ano, hora = "00", minuto = "00", segundo = "00"] = br;
    const data = fromZonedTime(`${ano}-${mes}-${dia}T${hora}:${minuto}:${segundo}`, FUSO);
    return Number.isNaN(data.getTime()) ? null : data;
  }

  if (/^\d{4}-\d{2}-\d{2}T/.test(limpo)) {
    const data = new Date(limpo);
    return Number.isNaN(data.getTime()) ? null : data;
  }
  return null;
}
