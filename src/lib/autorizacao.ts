/**
 * Regra de visibilidade de procedimentos — CLAUDE.md, regra 3.
 *
 * Módulo puro de propósito: não importa Auth.js, não importa Prisma Client de
 * runtime, não lê sessão. É a regra mais sensível do sistema e precisa ser
 * testável isoladamente. Quem amarra isso à sessão do usuário é `sessao.ts`.
 */
import { PapelNoAto, Papel, type Prisma, StatusAto, TipoDocumento } from "@prisma/client";
import { SemPermissao } from "./erros";

/** Estados em que o acesso externo aos documentos está liberado. */
export const ESTADOS_LIBERADOS: StatusAto[] = [
  StatusAto.SESSAO_REALIZADA,
  StatusAto.COMPOSICAO_INTEGRAL,
  StatusAto.COMPOSICAO_PARCIAL,
  StatusAto.REDESIGNADA,
  StatusAto.ENCERRADO_SEM_COMPOSICAO,
  StatusAto.SESSAO_PREJUDICADA,
];

/**
 * Estados em que o procedimento não avança mais.
 *
 * REDESIGNADA fica de fora de propósito: redesignar é remarcar a sessão, o
 * procedimento continua vivo. Ponto a confirmar com o cliente.
 */
export const ESTADOS_FINAIS: StatusAto[] = [
  StatusAto.CANCELADO,
  StatusAto.COMPOSICAO_INTEGRAL,
  StatusAto.COMPOSICAO_PARCIAL,
  StatusAto.ENCERRADO_SEM_COMPOSICAO,
  StatusAto.SESSAO_PREJUDICADA,
];

/**
 * Estados em que o encerramento administrativo ainda é permitido: do cadastro
 * até a validação da documentação. Expedida a Carta-Convite ao Interessado
 * Convidado (CONVIDADO_CONVOCADO em diante) o procedimento não pode mais ser
 * cancelado — a outra parte já foi convocada.
 */
export const ESTADOS_CANCELAVEIS: StatusAto[] = [
  StatusAto.RASCUNHO,
  StatusAto.AGUARDANDO_DOCUMENTACAO,
  StatusAto.DOCUMENTACAO_EM_ANALISE,
  StatusAto.DATA_CONFIRMADA,
];

export function podeCancelarAto(status: StatusAto): boolean {
  return ESTADOS_CANCELAVEIS.includes(status);
}

/**
 * Papéis no ato que dão acesso externo, por perfil de usuário.
 *
 * O vínculo tem que ser explícito e do papel certo: docs/10 diz que o
 * procurador vê o procedimento "se e somente se" existir ParteDoAto com
 * papel = PROCURADOR. Estar no ato como CONCILIADOR, por exemplo, não abre
 * acesso a nada.
 */
const PAPEIS_QUE_LIBERAM: Partial<Record<Papel, PapelNoAto[]>> = {
  [Papel.PARTE]: [PapelNoAto.SOLICITANTE, PapelNoAto.CONVIDADO],
  [Papel.PROCURADOR]: [PapelNoAto.PROCURADOR],
};

export type UsuarioAutorizavel = {
  papel: Papel;
  pessoaId: string | null;
};

/** Monta o `where` de ato para um usuário. */
export function montarFiltroDeAtos(usuario: UsuarioAutorizavel): Prisma.AtoWhereInput {
  if (usuario.papel === Papel.ADMIN || usuario.papel === Papel.OPERADOR) return {};

  const papeisAceitos = PAPEIS_QUE_LIBERAM[usuario.papel];
  if (!papeisAceitos || !usuario.pessoaId) throw new SemPermissao();

  return {
    status: { in: ESTADOS_LIBERADOS },
    partes: {
      some: {
        pessoaId: usuario.pessoaId,
        papel: { in: papeisAceitos },
      },
    },
  };
}

/**
 * Documentos que só a equipe da câmara vê, mesmo depois da sessão: os
 * arquivos da gravação trazidos do Zoom (vídeo, chat e transcrição). Pedido do
 * cliente em 12/2026; liberar para Interessados e procuradores é decisão dele,
 * por envolver imagem e voz das partes (LGPD), e ainda não foi tomada.
 */
export const TIPOS_SO_DA_EQUIPE: TipoDocumento[] = [
  TipoDocumento.GRAVACAO_SESSAO,
  TipoDocumento.CONVERSA_SESSAO,
  TipoDocumento.TRANSCRICAO_SESSAO,
];

/** Filtro de documento por perfil. Some com o que só a equipe vê. */
export function filtroDeDocumentos(papel: Papel): Prisma.DocumentoWhereInput {
  if (papel === Papel.ADMIN || papel === Papel.OPERADOR) return {};
  return { tipo: { notIn: TIPOS_SO_DA_EQUIPE } };
}
