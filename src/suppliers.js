'use strict';
// Lista de fornecedores de gift cards — benefício exclusivo do plano Loja.
//
// Fonte: PDF enviado pelo Pedro em 2026-12-13 ("DOC-20261213-WA0205"),
// material de 2020 organizado por região (EUA, Europa, Brasil, China).
// Só foram extraídos os FATOS (nome + site comercial público + as
// observações curtas de avaliação que o próprio material trazia, como
// "excelente" ou "melhor do Brasil"); nenhum texto do PDF é reproduzido.
// Links de afiliado/rastreamento foram limpos para o endereço direto.
//
// IMPORTANTE: a lista é antiga (2020) e nenhum preço constava no material.
// `highlight: true` = destaque pela avaliação do material e/ou por ser
// distribuidor/atacado (onde normalmente sai mais barato para revenda).
// Preço, estoque, reputação e existência atual de cada site precisam ser
// conferidos pelo vendedor antes de qualquer compra — ver o aviso na tela.
//
// Este arquivo fica SÓ no servidor: a lista nunca vai para o front público
// nem para quem não tem o plano Loja ativo (ver GET /api/suppliers).

// type: 'distribuidor' (atacado/B2B) | 'marketplace' | 'loja' | 'comparador' | 'oficial'
const SUPPLIER_CATEGORIES = [
  {
    id: 'brasil',
    name: '🇧🇷 Brasil',
    description: 'Fornecedores brasileiros ou com operação no Brasil — comece por aqui: Pix, nota e suporte em português.',
    suppliers: [
      { name: 'InComm', url: 'https://international.incomm.com/pt/latin-america/', type: 'distribuidor', highlight: true, note: 'Apontada no material como maior distribuidora do mundo e a melhor do Brasil.' },
      { name: 'Enterative', url: 'https://www.enterative.com.br/', type: 'distribuidor', highlight: true, note: 'Segundo o material, a distribuidora mais fácil de cadastrar.' },
      { name: 'Blackhawk Network', url: 'https://www.blackhawknetwork.com/lets-chat', type: 'distribuidor', highlight: true, note: 'Uma das maiores distribuidoras de gift cards do mundo.' },
      { name: 'Nuuvem', url: 'https://www.nuuvem.com/', type: 'loja', highlight: true, note: 'Avaliada no material como ótima para tudo (loja brasileira de jogos digitais).' },
      { name: 'Allied Brasil', url: 'http://www.alliedbrasil.com.br/', type: 'distribuidor', highlight: true, note: 'Costuma disponibilizar Xbox Live Gold com bons preços, segundo o material.' },
      { name: 'RCell Distribuidora', url: 'http://www.rcell.com.br/', type: 'distribuidor', highlight: true, note: 'Apontada como melhor distribuidora de games físicos e Xbox Live.' },
      { name: 'SND Distribuidora', url: 'https://www.snd.com.br/', type: 'distribuidor', highlight: true, note: 'Cartões Microsoft e jogos de PC.' },
      { name: 'Ecogames', url: 'http://www.ecogames.com/', type: 'distribuidor', highlight: true, note: 'Boa para games digitais da Ubisoft, segundo o material.' },
      { name: 'GamerStore', url: 'https://www.gamerstore.cl/', type: 'loja', highlight: true, note: 'Material cita os melhores preços em compras em quantidade (bulk). Site chileno — confira moeda e região dos códigos.' },
      { name: 'RecargaPay', url: 'https://recargapay.com.br/', type: 'loja', note: 'Recargas e gift cards com pagamento em real.' },
      { name: 'Epay Brasil', url: 'https://www.epaybrasil.com.br/', type: 'distribuidor', note: 'Distribuidora de produtos digitais pré-pagos.' },
      { name: 'Mundo Distribuidora', url: 'https://www.mundodistribuidora.com.br/comprar-gift-cards', type: 'distribuidor', note: 'Página de compra de gift cards da distribuidora.' },
      { name: 'Rimo', url: 'http://www.rimo.net/', type: 'distribuidor', note: 'Citada como Microsoft oficial no material.' },
      { name: 'Portal dos Créditos', url: 'https://www.portaldoscreditos.com.br/', type: 'loja', note: 'Créditos e gift cards para jogos.' },
      { name: 'Zero3Games', url: 'https://www.zero3games.com.br/loja/', type: 'loja', note: 'Loja brasileira de games e gift cards.' },
      { name: 'SharePlay Store', url: 'https://www.shareplaystore.com.br/', type: 'loja', note: 'Loja brasileira citada no material.' },
      { name: 'Rupave', url: 'https://rupave.com/', type: 'loja', note: 'Citada no material sem observação adicional.' },
      { name: 'Gameflip', url: 'https://gameflip.com/pt/overview/sell/gift-cards', type: 'marketplace', note: 'Marketplace para comprar e vender gift cards (página em português).' },
      { name: 'MTCGame', url: 'https://www.mtcgame.com/', type: 'marketplace', note: 'Marketplace internacional de gift cards e recargas.' },
      { name: 'Ubisoft Store', url: 'https://www.ubisoft.com/pt-br/', type: 'oficial', note: 'Loja oficial da Ubisoft no Brasil.' },
      { name: 'EA / Origin', url: 'https://www.ea.com/pt-br', type: 'oficial', note: 'Loja oficial da EA (o material citava a antiga Origin).' },
      { name: 'Steam', url: 'https://store.steampowered.com/?l=portuguese', type: 'oficial', note: 'Loja oficial da Steam em português.' },
      { name: 'GOG', url: 'https://www.gog.com/', type: 'oficial', note: 'Loja oficial da GOG (jogos sem DRM).' },
    ],
  },
  {
    id: 'eua',
    name: '🇺🇸 Estados Unidos e globais',
    description: 'Distribuidores americanos e marketplaces globais de chaves/gift cards. Atenção à região do código e à moeda.',
    suppliers: [
      { name: 'iCodes Wholesale', url: 'https://icodeswholesale.com/', type: 'distribuidor', highlight: true, note: 'Atacado (wholesale) de códigos — perfil de revenda.' },
      { name: 'Card Delivery', url: 'https://www.carddelivery.com/wholesale', type: 'distribuidor', highlight: true, note: 'Página de atacado (wholesale) de gift cards.' },
      { name: 'Blackhawk Network', url: 'https://blackhawknetwork.com/', type: 'distribuidor', highlight: true, note: 'Uma das maiores redes de distribuição de gift cards.' },
      { name: 'CDKeys', url: 'https://www.cdkeys.com/', type: 'loja', highlight: true, note: 'Loja global conhecida por preços baixos em chaves e gift cards.' },
      { name: 'Eneba', url: 'https://www.eneba.com/', type: 'marketplace', highlight: true, note: 'Marketplace global com comparação de preços entre vendedores.' },
      { name: 'Gamivo', url: 'https://www.gamivo.com/', type: 'marketplace', highlight: true, note: 'Marketplace global de chaves e gift cards.' },
      { name: 'Green Man Gaming', url: 'https://www.greenmangaming.com/pt/trade-in/', type: 'loja', highlight: true, note: 'Loja global; o material citava a página de trade-in.' },
      { name: 'Fanatical', url: 'https://www.fanatical.com/', type: 'loja', note: 'Loja global de chaves e pacotes de jogos.' },
      { name: 'MMOGA', url: 'https://www.mmoga.com/', type: 'marketplace', note: 'Marketplace de chaves, gift cards e itens.' },
      { name: 'SCDKey', url: 'https://br.scdkey.com/', type: 'loja', note: 'Loja com versão brasileira (br.scdkey.com).' },
      { name: 'Rola Games', url: 'https://www.rolagames.com/', type: 'distribuidor', note: 'Distribuidora citada no material.' },
      { name: 'EZGames Distribution', url: 'http://www.ezgroup.com/', type: 'distribuidor', note: 'Distribuidora americana de games.' },
      { name: 'Allplus Technology Distribution', url: 'https://www.allplus.com/', type: 'distribuidor', note: 'Distribuidora de tecnologia/games.' },
      { name: 'US Games Distribution', url: 'https://usgamesdist.com/', type: 'distribuidor', note: 'Distribuidora americana de games.' },
      { name: 'MCD Video Games', url: 'https://mcdvideogames.com/gift-cards/buy-wholesale-steam-gift-cards/', type: 'distribuidor', note: 'Atacado de gift cards Steam, segundo a página citada.' },
      { name: 'My Gift Card Supplier', url: 'https://www.mygiftcardsupply.com/', type: 'distribuidor', note: 'Fornecedor de gift cards para revenda.' },
      { name: 'NGC Group', url: 'https://www.ngc-group.com/', type: 'distribuidor', note: 'Grupo de distribuição de gift cards.' },
      { name: 'Gift Card Granny', url: 'https://www.giftcardgranny.com/', type: 'comparador', note: 'Comparador de gift cards com desconto. Material avisa: precisa de VPN.' },
      { name: 'Raise', url: 'https://www.raise.com/buy-gift-cards', type: 'marketplace', note: 'Marketplace de gift cards com desconto (EUA).' },
      { name: 'Cardpool', url: 'https://www.cardpool.com/', type: 'marketplace', note: 'Compra/venda de gift cards. Material avisa: usar VPN.' },
      { name: 'Gift Card Wiki', url: 'https://www.giftcardwiki.com/', type: 'comparador', note: 'Comparador de preços de gift cards.' },
      { name: 'RetailMeNot', url: 'https://www.retailmenot.com/', type: 'comparador', note: 'Cupons e ofertas, incluindo gift cards.' },
      { name: 'CardNow', url: 'https://cardnow.com/shop/', type: 'loja', note: 'Loja de gift cards citada no material.' },
      { name: 'Walmart USA', url: 'https://www.walmart.com/', type: 'loja', note: 'Varejo americano (o material citava um cartão Xbox). Material avisa: precisa de VPN.' },
      { name: 'Amazon USA', url: 'https://www.amazon.com/', type: 'loja', note: 'Varejo americano; o material citava gift card Xbox digital.' },
      { name: 'Newegg', url: 'https://www.newegg.com/', type: 'loja', note: 'Varejo de tecnologia/games nos EUA.' },
      { name: 'E-Gifts Discount Store (Bestvago)', url: 'https://www.bestvago.shop/', type: 'loja', note: 'Loja de gift cards com desconto citada no material — confira reputação com cuidado.' },
      { name: '2Game', url: 'https://2game.com/', type: 'loja', note: 'Loja global de chaves digitais.' },
      { name: 'BuyGames', url: 'https://www.buygames.ps/en/', type: 'loja', note: 'Loja de chaves digitais citada no material.' },
      { name: 'ConsoGames', url: 'https://consogame.com/', type: 'loja', note: 'Loja de chaves para consoles citada no material.' },
      { name: 'Difmark', url: 'https://difmark.com/en', type: 'marketplace', note: 'Marketplace de produtos digitais.' },
      { name: 'G2Play', url: 'https://www.g2play.net/', type: 'marketplace', note: 'Marketplace de chaves e gift cards.' },
      { name: 'Game Keys 4 All', url: 'https://www.gamekeys4all.com/', type: 'loja', note: 'Loja de chaves digitais.' },
      { name: 'Gamers Outlet', url: 'https://www.gamers-outlet.net/', type: 'loja', note: 'Loja de chaves digitais.' },
      { name: 'GamesPlanet', url: 'https://uk.gamesplanet.com/', type: 'loja', note: 'Loja europeia de chaves (citada na seção EUA do material).' },
      { name: 'GamesDeal', url: 'https://www.gamesdeal.com/', type: 'loja', note: 'Loja de chaves digitais.' },
      { name: 'Lexup', url: 'https://lexup.io/platform/xbox-live/', type: 'loja', note: 'Plataforma citada para Xbox Live.' },
    ],
  },
  {
    id: 'europa',
    name: '🇪🇺 Europa',
    description: 'Distribuidores europeus (muito Reino Unido) e lojas de chaves. Códigos europeus podem ser travados por região — confira antes.',
    suppliers: [
      { name: 'Centresoft', url: 'https://www.centresoft.co.uk/', type: 'distribuidor', highlight: true, note: 'Material avalia como excelente, especialmente para PSN UK.' },
      { name: 'Exertis', url: 'https://www.exertis.co.uk/', type: 'distribuidor', highlight: true, note: 'Material avalia como excelente para cartões Microsoft.' },
      { name: 'Emailed Xbox Live', url: 'https://www.emailedxboxlive.co.uk/', type: 'loja', highlight: true, note: 'Material avalia como excelente (códigos Xbox por e-mail).' },
      { name: 'G2A', url: 'https://www.g2a.com/', type: 'marketplace', highlight: true, note: 'Material avalia como excelente, mas avisa: tem que saber procurar (marketplace — confira o vendedor).' },
      { name: 'Instant Gaming', url: 'https://www.instant-gaming.com/', type: 'loja', highlight: true, note: 'Loja europeia conhecida por preços baixos em chaves.' },
      { name: 'Advantage Distribution', url: 'https://www.advantagedistribution.co.uk/', type: 'distribuidor', note: 'Distribuidora britânica.' },
      { name: 'GK Distribution', url: 'http://www.gkdistribution.co.uk/', type: 'distribuidor', note: 'Distribuidora britânica citada no material.' },
      { name: 'Plugin Digital', url: 'https://plugindigital.com/', type: 'distribuidor', note: 'Distribuidora digital europeia.' },
      { name: 'Creative Distribution', url: 'http://www.creativedistribution.co.uk/', type: 'distribuidor', note: 'Distribuidora britânica citada no material.' },
      { name: 'Soft Distribution', url: 'http://www.softdistribution.com/uk/', type: 'distribuidor', note: 'Distribuidora citada no material (Reino Unido).' },
      { name: 'Link Distribution', url: 'http://linkdistribution-uk.com/', type: 'distribuidor', note: 'Distribuidora britânica citada no material.' },
      { name: 'Games Rocket', url: 'https://www.gamesrocket.de/', type: 'loja', note: 'Loja alemã de chaves digitais.' },
      { name: 'Gaming Dragons', url: 'https://www.gamingdragons.com/', type: 'loja', note: 'Loja de chaves digitais.' },
      { name: 'GamersGate', url: 'https://br.gamersgate.com/', type: 'loja', note: 'Loja com versão brasileira.' },
      { name: 'Game Card Delivery', url: 'https://www.gamecarddelivery.com/', type: 'loja', note: 'Loja de gift cards citada no material.' },
      { name: 'Gift Card Store UK', url: 'https://www.giftcardstore.co.uk/', type: 'loja', note: 'Loja britânica de gift cards.' },
      { name: 'GAME UK', url: 'https://www.game.co.uk/en/digital/credit/', type: 'loja', note: 'Crédito digital da rede GAME (Reino Unido).' },
      { name: 'Amazon UK', url: 'https://amazon.co.uk', type: 'loja', note: 'Varejo britânico.' },
      { name: 'PayPal Gifts', url: 'https://www.paypal.com/us/gifts/all', type: 'loja', note: 'Página de gift cards do PayPal citada no material.' },
      { name: 'One4All', url: 'https://www.one4all.com/gift-cards-online.html', type: 'loja', note: 'Gift cards multi-loja (Europa).' },
      { name: 'Ecoplay', url: 'https://ecoplay.pt/pt/', type: 'loja', note: 'Loja portuguesa citada no material.' },
      { name: 'Bivavo', url: 'http://bivavo.store/', type: 'loja', note: 'Citada no material sem observação — confira reputação com cuidado.' },
      { name: 'GamesIn (EZGames)', url: 'https://www.ezgames.in/', type: 'loja', note: 'Loja citada na seção Europa do material (domínio indiano).' },
    ],
  },
  {
    id: 'china',
    name: '🇨🇳 China e Ásia',
    description: 'Seção curta do material. Marketplaces asiáticos exigem atenção redobrada a região do código e reputação do vendedor.',
    suppliers: [
      { name: 'Kinguin', url: 'https://www.kinguin.net/', type: 'marketplace', highlight: true, note: 'Marketplace global de chaves e gift cards (citado nesta seção do material).' },
      { name: 'Play-Asia', url: 'https://www.play-asia.com/', type: 'loja', highlight: true, note: 'Loja asiática conhecida de games e gift cards por região.' },
      { name: 'Alibaba', url: 'https://alibaba.com', type: 'marketplace', note: 'Material sugere pesquisar gift cards PlayStation. Marketplace B2B — risco alto, verifique muito bem o vendedor.' },
    ],
  },
];

const SUPPLIER_TOTAL = SUPPLIER_CATEGORIES
  .reduce((acc, c) => acc + c.suppliers.length, 0);
const SUPPLIER_HIGHLIGHTS = SUPPLIER_CATEGORIES
  .reduce((acc, c) => acc + c.suppliers.filter((s) => s.highlight).length, 0);

const SUPPLIERS_NOTICE = 'Lista de referência para o plano Loja, organizada a partir de material de 2020. '
  + 'Nenhum preço foi informado na fonte e sites podem ter mudado ou fechado desde então. '
  + 'Confira reputação, região do código, moeda, taxas e condições antes de comprar. '
  + 'O LootLoja não garante fornecedores de terceiros e não participa dessa compra: '
  + 'nunca pague adiantado sem verificar, comece com valor pequeno e desconfie de preço bom demais.';

function suppliersPayload() {
  return {
    total: SUPPLIER_TOTAL,
    highlights: SUPPLIER_HIGHLIGHTS,
    notice: SUPPLIERS_NOTICE,
    sourceNote: 'Organizada por região (Brasil, EUA/globais, Europa, China/Ásia). '
      + '⭐ Destaque = melhor avaliação no material de origem e/ou distribuidor/atacado, '
      + 'onde a revenda costuma sair mais barata.',
    categories: SUPPLIER_CATEGORIES.map((c) => ({
      id: c.id, name: c.name, description: c.description,
      suppliers: c.suppliers.map((s) => ({
        name: s.name, url: s.url, type: s.type,
        highlight: Boolean(s.highlight), note: s.note || '',
      })),
    })),
  };
}

module.exports = { suppliersPayload, SUPPLIER_TOTAL, SUPPLIER_HIGHLIGHTS };
