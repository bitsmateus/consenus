/**
 * Página de validação da assinatura digital — a última folha do PDF único da
 * assinatura (pedido do cliente em 12/2026: "baixar dentro do sistema o
 * documento assinado com os respectivos comprovantes e validação de
 * assinatura digital").
 *
 * Não é documento jurídico nem modelo do cliente: é o registro técnico do que
 * o validador da ZapSign respondeu sobre o PDF assinado. Por isso não tem
 * código próprio. Sai no papel timbrado, como todo PDF do sistema, e o
 * autenticador do rodapé aponta para o código do documento que foi validado
 * (a Ata ou o Termo de Acordo).
 *
 * Sem nome de parte: quem assinou já está no histórico da ZapSign, logo antes.
 */
import { cabecalhoDoDocumento, escapar, montarDocumento } from "./timbrado";

export type DadosDaValidacao = {
  numeroDoAto: string;
  /** "Ata de Sessão Privada de Conciliação", "Termo de Acordo" */
  documento: string;
  codigoDoDocumento: string;
  nomeDoArquivoAssinado: string;
  hashDoAssinado: string;
  valida: boolean;
  mensagem: string;
  autoridade: string | null;
  certificado: string | null;
  dataDaAssinatura: string | null;
  /** data e hora da validação, já formatadas em America/Sao_Paulo */
  validadaEm: string;
};

function linha(rotulo: string, valor: string | null): string {
  return `<p style="margin:0 0 2.2mm;text-align:left;"><strong>${escapar(rotulo)}:</strong> ${escapar(valor) || "não informado pelo validador"}</p>`;
}

export function paginaDeValidacao(dados: DadosDaValidacao): string {
  const resultado = dados.valida
    ? "Assinatura digital VÁLIDA"
    : "Assinatura digital NÃO CONFIRMADA pelo validador";

  const corpo = `
${cabecalhoDoDocumento("Validação de assinatura digital", dados.codigoDoDocumento)}

<h2>Documento validado</h2>
<div class="itens">
  ${linha("Procedimento", dados.numeroDoAto)}
  ${linha("Documento", dados.documento)}
  ${linha("Arquivo assinado", dados.nomeDoArquivoAssinado)}
  <p style="margin:0 0 2.2mm;text-align:left;word-break:break-all;"><strong>SHA-256 do arquivo assinado:</strong> ${escapar(dados.hashDoAssinado)}</p>
  ${linha("Plataforma de assinatura", "ZapSign")}
</div>

<h2>Resultado</h2>
<p style="font-size:12pt;font-weight:bold;text-align:left;">${escapar(resultado)}</p>
<div class="itens">
  ${linha("Resposta do validador", dados.mensagem)}
  ${linha("Autoridade certificadora", dados.autoridade)}
  ${linha("Titular do certificado", dados.certificado)}
  ${linha("Data da assinatura digital (como informada pelo validador)", dados.dataDaAssinatura)}
  ${linha("Validação realizada em", dados.validadaEm)}
</div>

<h2>Como ler este documento</h2>
<p style="margin-bottom:3mm;">As páginas anteriores trazem, nesta ordem, a cópia do documento assinado e o
histórico de atividades emitido pela ZapSign, com o registro de cada
assinatura. Esta página registra a conferência da assinatura digital do
arquivo assinado, feita pelo validador da própria ZapSign.</p>
<p>A assinatura digital é verificável no arquivo assinado original, que
permanece no repositório do procedimento com o SHA-256 acima. Este arquivo
único é cópia de consulta: ao juntar as páginas, a assinatura digital não é
transportada.</p>`;

  return montarDocumento(corpo);
}
