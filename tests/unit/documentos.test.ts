import { describe, expect, it } from "vitest";
import { cpfEhValido, cnpjEhValido, documentoEhValido, formatarDocumento } from "@/lib/documentos";

describe("validação de CPF e CNPJ", () => {
  it("aceita CNPJ real do cliente", () => {
    expect(cnpjEhValido("68.052.966/0001-06")).toBe(true);
  });

  it("aceita CNPJ real da NX", () => {
    expect(cnpjEhValido("59.935.008/0001-92")).toBe(true);
  });

  it("rejeita CNPJ com dígito verificador errado", () => {
    expect(cnpjEhValido("68.052.966/0001-07")).toBe(false);
  });

  it("rejeita sequência repetida", () => {
    expect(cpfEhValido("111.111.111-11")).toBe(false);
    expect(cnpjEhValido("11.111.111/1111-11")).toBe(false);
  });

  it("rejeita tamanho inválido", () => {
    expect(documentoEhValido("123")).toBe(false);
  });

  it("formata para exibição", () => {
    expect(formatarDocumento("68052966000106")).toBe("68.052.966/0001-06");
  });
});

describe("documento único (carta + comprovante)", () => {
  it("junta os PDFs na ordem, página por página", async () => {
    const { PDFDocument } = await import("pdf-lib");
    const { juntarPdfs } = await import("@/lib/documento-unico");
    async function pdf(paginas: number, largura: number) {
      const doc = await PDFDocument.create();
      for (let i = 0; i < paginas; i++) doc.addPage([largura, 800]);
      return Buffer.from(await doc.save());
    }

    const junto = await PDFDocument.load(await juntarPdfs([await pdf(2, 500), await pdf(1, 600)]));
    expect(junto.getPageCount()).toBe(3);
    // a carta vem antes do comprovante
    expect(junto.getPages().map((p) => p.getWidth())).toEqual([500, 500, 600]);
  });

  it("só a Carta-Convite ganha documento único", async () => {
    const { envioTemDocumentoUnico } = await import("@/lib/documento-unico");
    expect(envioTemDocumentoUnico("CARTA_CONVITE_SOLICITANTE")).toBe(true);
    expect(envioTemDocumentoUnico("CARTA_CONVITE_CONVIDADO")).toBe(true);
    expect(envioTemDocumentoUnico("ATA")).toBe(false);
  });
});
