/**
 * Preparo que roda uma vez, antes de qualquer worker do Playwright.
 *
 * Ativa o segundo fator do operador direto no banco. Seis arquivos entram com
 * essa conta, em paralelo, e cada "Configurar agora" gera um segredo novo
 * (src/acoes/seguranca.ts): dois workers configurando ao mesmo tempo se
 * sobrescreviam, e o código de um era conferido contra o segredo do outro.
 *
 * O cadastro do segundo fator pela tela continua coberto: a conta do admin,
 * usada só pelo fluxo completo, em série, é zerada lá e passa por ele.
 */
import { authenticator } from "otplib";
import { CONTAS, db } from "./apoio";

export default async function preparoGlobal(): Promise<void> {
  await db.usuario.updateMany({
    where: { email: CONTAS.operador, totpAtivo: false },
    data: { totpSecret: authenticator.generateSecret(), totpAtivo: true },
  });
  await db.$disconnect();
}
