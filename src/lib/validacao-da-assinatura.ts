/**
 * Resultado da validação da assinatura digital, guardado e lido de volta.
 * Módulo puro: a tela usa sem carregar o motor de PDF nem a API da ZapSign.
 */
import type { ValidacaoDaAssinatura } from "./zapsign";

/**
 * A resposta do validador é guardada inteira, em JSON, em
 * `OperacaoAssinatura.validacaoDetalhe`: a página de validação refeita mais
 * tarde (falha no meio, botão) precisa da autoridade e do certificado, não só
 * da mensagem.
 */
export function guardarValidacao(v: ValidacaoDaAssinatura): string {
  return JSON.stringify(v);
}

export function lerValidacaoGuardada(valida: boolean, texto: string | null): ValidacaoDaAssinatura {
  try {
    const dados = JSON.parse(texto ?? "") as Partial<ValidacaoDaAssinatura>;
    if (dados && typeof dados === "object" && typeof dados.mensagem === "string") {
      return {
        valida,
        mensagem: dados.mensagem,
        autoridade: dados.autoridade ?? null,
        certificado: dados.certificado ?? null,
        dataDaAssinatura: dados.dataDaAssinatura ?? null,
      };
    }
  } catch {
    // texto solto: vale como mensagem
  }
  return { valida, mensagem: texto ?? "", autoridade: null, certificado: null, dataDaAssinatura: null };
}

/** Texto do validador numa linha só, para a tela e a linha do tempo. */
export function resumoDaValidacao(v: ValidacaoDaAssinatura): string {
  return [
    v.mensagem,
    v.autoridade && `Autoridade certificadora: ${v.autoridade}`,
    v.certificado && `Certificado: ${v.certificado}`,
    v.dataDaAssinatura && `Assinado em: ${v.dataDaAssinatura}`,
  ]
    .filter(Boolean)
    .join(" · ")
    .slice(0, 1000);
}

