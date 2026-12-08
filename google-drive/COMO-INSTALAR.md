# Conectar o Google Drive à Expedição (uma vez só, ~5 minutos)

Use a conta do Google onde os arquivos devem ficar.

1. Abra https://script.google.com e clique em **Novo projeto**.
2. Dê o nome **Versatile PDV – Expedição** (canto de cima, "Projeto sem título").
3. Apague o que estiver escrito e **cole todo o conteúdo** do arquivo `ExpedicaoDrive.gs`. Clique em 💾 Salvar.
4. No menu de funções (ao lado de "Depurar"), escolha **autorizar** e clique em **Executar**.
   - O Google vai pedir permissão: **Revisar permissões → escolha sua conta → Avançado → Acessar (não seguro) → Permitir**.
   - É normal o aviso "não verificado": o programa é seu, só você usa.
   - Vai aparecer "Pronto! Pasta: …" e a pasta **Versatile PDV – Envios** é criada no seu Drive.
5. Clique em **Implantar → Nova implantação**.
   - Tipo (engrenagem): **App da Web**.
   - Executar como: **Eu**.
   - Quem pode acessar: **Qualquer pessoa**.
   - Clique em **Implantar** e copie o **URL do app da Web** (termina em `/exec`).
6. No PDV: **Envios → Mensagens → Google Drive**, cole o endereço e salve.

Pronto. A partir daí, quem registrar fotos/vídeos na **Expedição** grava direto na pasta do seu Drive,
na qualidade original. O programa só aceita envio com autorização do PDV (vale 15 minutos e só é dada para
quem está logado), então ninguém de fora consegue gravar nada.

Se um dia mudar o código: **Implantar → Gerenciar implantações → editar (lápis) → Nova versão**. O endereço continua o mesmo.
