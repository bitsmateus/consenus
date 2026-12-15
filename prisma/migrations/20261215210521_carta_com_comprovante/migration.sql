-- Documento único (pedido do cliente em 12/2026): a Carta-Convite e a prova
-- de entrega da AR Online juntas num PDF só. Os originais continuam no
-- repositório; este é um documento a mais, vinculado ao envio.

-- AlterEnum
ALTER TYPE "TipoDocumento" ADD VALUE 'CARTA_COM_COMPROVANTE';

-- AlterTable
ALTER TABLE "Envio" ADD COLUMN     "documentoUnicoId" TEXT;

-- AddForeignKey
ALTER TABLE "Envio" ADD CONSTRAINT "Envio_documentoUnicoId_fkey" FOREIGN KEY ("documentoUnicoId") REFERENCES "Documento"("id") ON DELETE SET NULL ON UPDATE CASCADE;
