/**
 * Consultas das telas, já amarradas à sessão do usuário.
 *
 * Cada função compõe `filtroDeAtosVisiveis()` com os filtros da tela antes de
 * chamar a consulta correspondente. **Use estas nas páginas** — nunca monte um
 * `where` de Ato sem passar por aqui (CLAUDE.md, regra 3).
 */
import type { Prisma } from "@prisma/client";
import {
  buscarAtoEm,
  comFiltros,
  contarConciliadoresEm,
  contarPorModalidadeEm,
  contarPorProcuracaoEm,
  contarPorStatusEm,
  listarCompromissosEm,
  contarInteressadosEm,
  contarProcuradoresEm,
  listarAtosEm,
  type FiltrosDeAtos,
} from "./consultas-de-atos";
import { db } from "./db";
import { exigirUsuario, filtroDeAtosVisiveis, filtroDeDocumentos } from "./sessao";

export type { FiltrosDeAtos } from "./consultas-de-atos";
export { listarPessoas } from "./consultas-de-atos";

export async function montarWhereDeAtos(filtros: FiltrosDeAtos): Promise<Prisma.AtoWhereInput> {
  return comFiltros(await filtroDeAtosVisiveis(), filtros);
}

export async function listarAtos(filtros: FiltrosDeAtos) {
  return listarAtosEm(await montarWhereDeAtos(filtros), filtros);
}

/** Contagem por status, respeitando busca e filtro de procurador já aplicados. */
export async function contarPorStatus(filtros: FiltrosDeAtos) {
  return contarPorStatusEm(await montarWhereDeAtos({ ...filtros, status: undefined }));
}

/** Quantos confirmados (passo 3 efetivado) dentro dos demais filtros da tela. */
export async function contarConfirmados(filtros: FiltrosDeAtos): Promise<number> {
  return db.ato.count({
    where: await montarWhereDeAtos({ ...filtros, situacao: "confirmados" }),
  });
}

export async function contarPorProcurador(filtros: FiltrosDeAtos) {
  return contarProcuradoresEm(await montarWhereDeAtos({ ...filtros, procuradorId: undefined }));
}

export async function contarPorInteressado(filtros: FiltrosDeAtos) {
  return contarInteressadosEm(await montarWhereDeAtos({ ...filtros, interessadoId: undefined }));
}

export async function contarPorConciliador(filtros: FiltrosDeAtos) {
  return contarConciliadoresEm(await montarWhereDeAtos({ ...filtros, conciliadorId: undefined }));
}

export async function contarPorModalidade(filtros: FiltrosDeAtos) {
  return contarPorModalidadeEm(await montarWhereDeAtos({ ...filtros, modalidade: undefined }));
}

export async function contarPorProcuracao(filtros: FiltrosDeAtos) {
  return contarPorProcuracaoEm(await montarWhereDeAtos({ ...filtros, comProcuracao: undefined }));
}

/** Sessões marcadas no período, só as dos procedimentos que o usuário pode ver. */
export async function listarCompromissos(de: Date, ate: Date) {
  return listarCompromissosEm(await filtroDeAtosVisiveis(), de, ate);
}

export async function buscarAto(id: string) {
  const usuario = await exigirUsuario();
  const filtro = await filtroDeAtosVisiveis();
  return buscarAtoEm({ AND: [{ id }, filtro] }, filtroDeDocumentos(usuario.papel));
}
