# SAFE Academy · Área de Membros do Corpo Clínico

Módulos com aulas gravadas, barra de progresso, pré-teste e pós-teste (mínimo 90%, até 3 tentativas). O administrador monta os módulos e as aulas pelo painel.

## Publicar no Netlify

1. Importe este repositório em **Add new site → Import from Git**. Não é preciso configurar build.
2. Em **Site configuration → Environment variables**, crie:
   - `SESSION_SECRET`: texto longo e aleatório (ex.: 64 caracteres).
   - `ADMIN_PASSWORD`: senha do administrador.
3. Faça um novo deploy para as variáveis entrarem em vigor.

Os dados (módulos, aulas, médicos e progresso) ficam no Netlify Blobs, não no código. Não há senhas no repositório.

## Uso

- **Administrador:** entra pelo link "Acesso do administrador". Em "Módulos e aulas", cria módulos e adiciona aulas com link de vídeo e perguntas. Em "Acompanhamento", vê o progresso de cada médico. Em "Médicos", cadastra CRM, nome e senha inicial.
- **Médico:** entra com CRM e senha, escolhe um módulo, assiste a aula, faz o pré-teste e o pós-teste.

## Regras

- Aula concluída = aula marcada como assistida **e** pós-teste aprovado.
- Pré-teste: uma tentativa, só para medir o ponto de partida.
- Pós-teste: até 3 tentativas, aprovação com 90% ou mais.
- O gabarito fica só no servidor.

## Limitação

"Marcar como assistida" é confirmação manual. O sistema não sabe se o vídeo foi visto até o fim.
