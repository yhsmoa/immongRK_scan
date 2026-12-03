require('dotenv').config();

// 환경변수 확인
console.log('=== 환경변수 확인 ===');
console.log('SUPABASE_URL:', process.env.SUPABASE_URL || '없음');
console.log('SUPABASE_SERVICE_ROLE_KEY:', process.env.SUPABASE_SERVICE_ROLE_KEY ? '설정됨' : '없음');
console.log('====================');

const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const xlsx = require('xlsx');
const path = require('path');
const cors = require('cors');
const compression = require('compression');
const http = require('http');
const socketIo = require('socket.io');
const Order = require('./models/order');
const NewOrder = require('./models/newOrder'); // NewOrder 모델 추가
const upload = require('./middleware/upload');
const XlsxPopulate = require('xlsx-populate');
const fs = require('fs');
const ChinaImport = require('./models/chinaImport');
const { createClient } = require('@supabase/supabase-js');
const { weihaiQtyByBarcode } = require('./routes/rkWeihai');
const rkWow = require('./routes/rkWow');

const app = express();
const server = http.createServer(app);
const io = socketIo(server);

const PORT = process.env.PORT || 3001;

// 응답 gzip 압축 — 목록 API 가 수 MB JSON 을 내려주므로 전송량을 1/10 수준으로 줄인다 (정적 파일 포함)
app.use(compression());

// UTF-8 인코딩 설정
app.use((req, res, next) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  next();
});

// MongoDB Atlas 연결
const MONGODB_URI = process.env.MONGODB_URI || "mongodb+srv://immongorder1:djajskek1@cluster0.wo05sle.mongodb.net/test?retryWrites=true&w=majority&appName=Cluster0";
mongoose.connect(MONGODB_URI, {
  useNewUrlParser: true,
  useUnifiedTopology: true,
})
.then(() => console.log('✅ MongoDB Atlas 연결 성공'))
.catch(err => console.error('❌ MongoDB Atlas 연결 실패:', err));

require('./routes/rkAuth')(app, io); // 로그인 · 등급 gate — static 보다 앞이어야 한다 (docs/plan-auth.md)
app.use(express.static(__dirname));
app.use(express.static(__dirname + '/public'));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// ✅ 이 부분이 꼭 있어야 /rocket 페이지가 열림!
app.get('/rocket', (req, res) => {
  res.sendFile(path.join(__dirname, 'rocket.html'));
});

// ✅ 요약 페이지 (발주서 전체 요약)
app.get('/summary', (req, res) => {
  res.sendFile(path.join(__dirname, 'summary.html'));
});

// ✅ DB 정보 페이지 (페이지별 Supabase 테이블 안내)
app.get('/dbInfo', (req, res) => {
  res.sendFile(path.join(__dirname, 'dbInfo.html'));
});

// ✅ 출고준비 페이지 (요약에서 선택한 발주서 준비 작업)
app.get('/shipPrepare', (req, res) => {
  res.sendFile(path.join(__dirname, 'shipPrepare.html'));
});

// ✅ 검수 페이지 (요약에서 선택한 발주서 — 발주/준비/스캔 수량 대조)
app.get('/shipInspect', (req, res) => {
  res.sendFile(path.join(__dirname, 'shipInspect.html'));
});

// ✅ 스캔 페이지 라우트 추가
app.get('/scan', (req, res) => {
  res.sendFile(path.join(__dirname, 'scan.html'));
});

// 쉽먼트 페이지(/shipment)는 routes/rkAuth.js 가 등급별로 렌더한다

// ✅ 상품부족 페이지 라우트 추가
app.get('/shortage', (req, res) => {
  res.sendFile(path.join(__dirname, 'shortage.html'));
});

// ==================== 전면 전환: Supabase 라우터 (기존 Mongo 라우트보다 먼저 매칭) ====================
// 문제 발생 시 아래 한 줄만 주석 처리하면 즉시 기존 MongoDB 로직으로 롤백됨.
app.use(require('./routes/rkOrders')(io));
app.use(require('./routes/rkOrdersExtra'));
app.use(require('./routes/rkNewOrders'));
app.use(require('./routes/rkInventory'));
app.use(require('./routes/rkCompAge')); // 상품관리 [혼용률/권장연령] — 엑셀로 혼용률 · 이유몽 사이즈로 권장연령 (compAge.js)
app.use(require('./routes/rkChinaImport'));
app.use(require('./routes/rkStocks'));
app.use(require('./routes/rkInbound'));
app.use(require('./routes/rkShippingList'));
app.use(require('./routes/rkShipScan'));
app.use(require('./routes/rkAllocate')); // 신규 발주서 가상버전 [배정] — 재고+입고 통합 배정 (docs/plan-neworder-virtual.md)
app.use(rkWow); // 와우출고 — 위해 창고 배정·위해 박스를 구매 DB 와 맞추기 (/api/wow/*, docs/plan-wow.md)
app.use(require('./routes/rkWowSplit')); // 와우출고 박스 나누기 — 1688-invoice 중국 모바일이 부른다 (POST /api/wow/box-split, 공유 열쇠)
app.use(require('./routes/rkAdItems'));
app.use(require('./routes/rkLabel'));   // 라벨 출력 연동 (label-service 임베드)
app.use(require('./routes/rkShipDocs')); // 쉽먼트 [순서정리] — 쿠팡 부착문서·동봉문서 PDF 재정렬
app.use(require('./routes/rkRanking')); // 발주 랭킹 (/ranking · /api/ranking)
app.use(require('./routes/rkWeihai')); // 상품부족 위해 주문·장바구니 (purchase-agent DB · immongbr)
app.use(require('./routes/rkAnalytics')); // 데이터 분석 (/analytics · /api/analytics) — docs/plan-analytics.md

// 발주서 목록 가져오기
app.get('/api/orders', async (req, res) => {
    try {
        const orders = await Order.find().sort({ 입고예정일: 1, 물류센터: 1, 발주번호: 1 });
        
        // 각 발주서에 대해 중복 바코드 제거 처리
        const processedOrders = orders.map(order => {
            const orderObj = order.toObject();
            
            // 쉽먼트 페이지에서 호출된 경우 박스정보가 있는 상품만 반환
            const referer = req.headers.referer || '';
            if (referer.includes('/shipment')) {
                // 박스정보가 있는 상품만 필터링
                orderObj.상품정보 = orderObj.상품정보.filter(product => 
                    product.박스정보 && product.박스정보 !== 'undefined' && product.스캔수량 > 0
                );
                return orderObj;
            }
            
            // 다른 페이지에서 호출된 경우 중복 제거된 데이터 제공
            // 중복 바코드 제거 및 스캔 수량 합산
            const uniqueProducts = [];
            const processedBarcodes = new Set();
            
            // 원본 상품 항목 먼저 추가 (박스정보 없는 항목)
            orderObj.상품정보.filter(p => !p.박스정보).forEach(product => {
                uniqueProducts.push({
                    ...product,
                    입고1: product.입고1 || '-',
                    입고2: product.입고2 || '-'
                });
                processedBarcodes.add(product.상품바코드);
            });
            
            // 첫 번째 순회에서 처리하지 않은 상품 확인 (원본이 없는 경우)
            orderObj.상품정보.forEach(product => {
                if (!processedBarcodes.has(product.상품바코드)) {
                    // 이 바코드에 대한 원본 상품이 없는 경우, 박스정보를 제거하고 추가
                    const newProduct = {...product};
                    delete newProduct.박스정보;
                    uniqueProducts.push({
                        ...newProduct,
                        입고1: newProduct.입고1 || '-',
                        입고2: newProduct.입고2 || '-'
                    });
                    processedBarcodes.add(product.상품바코드);
                }
            });
            
            // 응답에서 중복 제거된 상품 정보로 교체
            orderObj.상품정보 = uniqueProducts;
            
            return orderObj;
        });
        
        res.json(processedOrders);
    } catch (error) {
        console.error('발주서 목록 조회 중 오류 발생:', error);
        res.status(500).json({ error: '발주서 목록을 불러오는데 실패했습니다.' });
    }
});

// 발주서 상세 조회 API
app.get('/api/orders/:orderNumber', async (req, res) => {
    try {
        const orderNumber = req.params.orderNumber;
        const order = await Order.findOne({ 발주번호: orderNumber });
        
        if (!order) {
            return res.status(404).json({ error: '발주서를 찾을 수 없습니다.' });
        }
        
        // 발주서 데이터 복사
        const responseOrder = JSON.parse(JSON.stringify(order));
        
        // 쉽먼트 페이지에서 호출된 경우
        const referer = req.headers.referer || '';
        if (referer.includes('/shipment')) {
            // 박스정보가 있는 스캔된 상품만 반환
            responseOrder.상품정보 = responseOrder.상품정보.filter(product => 
                product.박스정보 && product.박스정보 !== '-' && product.스캔수량 > 0
            );
            return res.json(responseOrder);
        }
        
        // 다른 페이지에서 호출된 경우 중복 제거된 데이터 제공
        const uniqueProducts = [];
        const processedBarcodes = new Set();
        
        // 원본 상품 항목 먼저 추가 (박스정보 없는 항목)
        responseOrder.상품정보.filter(p => !p.박스정보).forEach(product => {
            uniqueProducts.push(product);
            processedBarcodes.add(product.상품바코드);
        });
        
        // 첫 번째 순회에서 처리하지 않은 상품 확인 (원본이 없는 경우)
        responseOrder.상품정보.forEach(product => {
            if (!processedBarcodes.has(product.상품바코드)) {
                // 이 바코드에 대한 원본 상품이 없는 경우, 박스정보를 제거하고 추가
                const newProduct = {...product};
                delete newProduct.박스정보;
                uniqueProducts.push(newProduct);
                processedBarcodes.add(product.상품바코드);
            }
        });
        
        // 응답에서 중복 제거된 상품 정보로 교체
        responseOrder.상품정보 = uniqueProducts;
        
        // 전송할 응답 데이터 준비
        // 박스 정보가 있는 항목은 쉽먼트 페이지에서만 표시되도록 필터링
        const scanResponseOrder = JSON.parse(JSON.stringify(order));

        // rocket.html 페이지나 scan.html 페이지에서 호출된 경우 데이터 가공
        if (referer.includes('/rocket')) {
            // 중복 바코드 제거 및 스캔 수량 합산 (rocket 페이지용)
            const uniqueProducts = [];
            const processedBarcodes = new Set();
            
            // 원본 상품 항목 먼저 추가 (박스정보 없는 항목)
            scanResponseOrder.상품정보.filter(p => !p.박스정보).forEach(product => {
                uniqueProducts.push(product);
                processedBarcodes.add(product.상품바코드);
            });
            
            // 첫 번째 순회에서 처리하지 않은 상품 확인 (원본이 없는 경우)
            scanResponseOrder.상품정보.forEach(product => {
                if (!processedBarcodes.has(product.상품바코드)) {
                    // 이 바코드에 대한 원본 상품이 없는 경우, 박스정보를 제거하고 추가
                    const newProduct = {...product};
                    delete newProduct.박스정보;
                    uniqueProducts.push(newProduct);
                    processedBarcodes.add(product.상품바코드);
                }
            });
            
            // 응답에서 중복 제거된 상품 정보로 교체
            scanResponseOrder.상품정보 = uniqueProducts;
        } else if (referer.includes('/scan')) {
            // scan 페이지용 - 박스 정보가 포함된 모든 상품 목록 제공
            // 원본 상품(박스정보 없는)과 박스별 상품 모두 포함
            
            // 원본 상품 목록
            const originalProducts = scanResponseOrder.상품정보.filter(p => !p.박스정보);
            
            // 박스별 상품 목록 (정렬 및 그룹화)
            const boxProducts = scanResponseOrder.상품정보.filter(p => p.박스정보)
                .sort((a, b) => {
                    // 박스 번호 기준 정렬
                    const boxNumberA = a.박스정보.split('-')[0];
                    const boxNumberB = b.박스정보.split('-')[0];
                    return boxNumberA.localeCompare(boxNumberB);
                });
            
            // 모든 상품 목록 통합 (원본 + 박스별)
            scanResponseOrder.상품정보 = [...originalProducts, ...boxProducts];
        }
        
        res.json(scanResponseOrder);
    } catch (error) {
        console.error('발주서 상세 조회 중 오류 발생:', error);
        res.status(500).json({ error: '발주서를 불러오는데 실패했습니다.' });
    }
});

// Excel 파일 업로드 처리
app.post('/api/upload', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: '파일이 업로드되지 않았습니다.' });
        }

        // 파일 버퍼에서 직접 읽기
        const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
        const worksheet = workbook.Sheets[workbook.SheetNames[0]];
        const data = xlsx.utils.sheet_to_json(worksheet, { header: 'A' });

        // 1행(헤더)을 제외하고 2행부터 데이터 처리
        const dataRows = data.slice(1);

        // 발주번호로 그룹화
        const groupedData = {};
        dataRows.forEach(row => {
            const orderNumber = row['A']; // 발주번호
            if (!orderNumber) return;

            if (!groupedData[orderNumber]) {
                groupedData[orderNumber] = {
                    발주번호: orderNumber,
                    입고예정일: row['U'] || '', // 입고예정일 (U열로 수정)
                    물류센터: row['B'] || '', // 물류센터
                    상품수: 0,
                    발주수량: 0,
                    확정수량: 0,
                    스캔수량: 0,
                    상품정보: []
                };
            }
            groupedData[orderNumber].상품수++;
            groupedData[orderNumber].발주수량 += parseInt(row['H']) || 0; // 발주수량
            groupedData[orderNumber].확정수량 += parseInt(row['I']) || 0; // 확정수량
            
            // 상품 정보 추가 (A~V열 모두 저장)
            groupedData[orderNumber].상품정보.push({
                상품번호: row['E'] || '', // 상품번호
                상품바코드: row['F'] || '', // 상품바코드
                상품이름: row['G'] || '', // 상품명
                발주수량: parseInt(row['H']) || 0, // 발주수량
                확정수량: parseInt(row['I']) || 0, // 확정수량
                스캔수량: 0, // 초기 스캔수량은 0
                '유통(소비)기한': row['J'] || '', // 유통(소비)기한
                제조일자: row['K'] || '', // 제조일자
                생산년도: row['L'] || '', // 생산년도
                납품부족사유: row['M'] || '', // 납품부족사유
                회송담당자: row['N'] || '', // 회송담당자
                '회송담당자 연락처': row['O'] || '', // 회송담당자 연락처
                회송지주소: row['P'] || '', // 회송지주소
                매입가: parseFloat(row['Q']) || 0, // 매입가
                공급가: parseFloat(row['R']) || 0, // 공급가
                부가세: parseFloat(row['S']) || 0, // 부가세
                '총발주 매입금': parseFloat(row['T']) || 0, // 총발주 매입금
                입고유형: row['C'] || '', // 입고유형
                발주상태: row['D'] || '', // 발주상태
                발주등록일시: row['V'] || '' // 발주등록일시
            });
        });

        // 중복 체크 및 저장
        const duplicateOrders = [];
        const newOrders = [];
        
        for (const orderNumber in groupedData) {
            const existingOrder = await Order.findOne({ 발주번호: orderNumber });
            if (existingOrder) {
                duplicateOrders.push(orderNumber);
            } else {
                newOrders.push(groupedData[orderNumber]);
            }
        }

        // 새로운 발주서만 저장
        if (newOrders.length > 0) {
            await Order.insertMany(newOrders);
        }

        // 응답 메시지 구성
        let message = '';
        if (newOrders.length > 0) {
            message += `${newOrders.length}개의 발주서가 추가되었습니다.`;
        }
        if (duplicateOrders.length > 0) {
            message += `\n다음 발주서는 이미 존재합니다:\n${duplicateOrders.join(', ')}`;
        }

        res.json({ 
            message: message,
            added: newOrders.length,
            duplicates: duplicateOrders
        });

    } catch (error) {
        console.error('파일 처리 중 오류 발생:', error);
        res.status(500).json({ error: '파일 처리 중 오류가 발생했습니다.' });
    }
});

// 발주서 삭제 API 제거됨 (구 MongoDB 경로).
// routes/rkOrders.js 의 Supabase 버전과 함께 삭제 기능을 없앴다.
// 발주서는 지우지 않고 /api/orders/complete 로 status 를 DONE 으로 바꾼다.

// 바코드 스캔 API
app.post('/api/scan', async (req, res) => {
    try {
        const { orderNumber, barcode, boxNumber, boxSize, quantity } = req.body;
        // quantity 값이 없으면 기본값 1 사용
        const scanQuantity = quantity ? parseInt(quantity) : 1;
        
        // 발주서 조회
        const order = await Order.findOne({ 발주번호: orderNumber });
        if (!order) {
            return res.status(404).json({ message: '발주서를 찾을 수 없습니다.' });
        }
        
        // 박스 정보
        const boxInfo = boxNumber && boxSize ? `${boxNumber}-${boxSize}` : null;
        if (!boxInfo) {
            return res.status(400).json({ message: '박스 정보가 필요합니다.' });
        }
        
        // 바코드로 상품 찾기 (원본 상품)
        const productIndex = order.상품정보.findIndex(p => p.상품바코드 === barcode && !p.박스정보);
        if (productIndex === -1) {
            return res.status(404).json({ message: '해당 바코드의 상품을 찾을 수 없습니다.' });
        }
        
        // 확정 수량 초과 체크
        const product = order.상품정보[productIndex];
        const confirmedCount = product.확정수량 || 0;
        
        // 이미 스캔된 동일 바코드의 스캔수량 계산 (쉽먼트 항목에서)
        const scannedItems = order.상품정보.filter(
            p => p.상품바코드 === barcode && p.박스정보
        );
        const scannedTotal = scannedItems.reduce((sum, p) => sum + (p.스캔수량 || 0), 0);
        
        // 원본 상품의 스캔수량
        const originalScanCount = product.스캔수량 || 0;
        
        // 추가할 수량으로 인해 확정 수량을 초과하는지 체크
        if (scannedTotal + scanQuantity > confirmedCount) {
            return res.status(400).json({ message: `추가할 수량(${scanQuantity})으로 인해 확정 수량(${confirmedCount})을 초과합니다. 현재 스캔 수량: ${scannedTotal}` });
        }
        
        // 해당 박스에 이미 같은 바코드 상품이 있는지 확인
        const existingBoxProductIndex = order.상품정보.findIndex(
            p => p.상품바코드 === barcode && p.박스정보 === boxInfo
        );
        
        if (existingBoxProductIndex !== -1) {
            // 이미 같은 박스에 같은 바코드가 있으면 스캔수량 증가
            order.상품정보[existingBoxProductIndex].스캔수량 += scanQuantity;
        } else {
            // 같은 박스에 없으면 새로운 항목 추가 (쉽먼트 전용 항목)
            // 이 항목은 _id를 바꿔서 발주서 상세리스트에서 제외되도록 함
            const newProduct = {
                ...JSON.parse(JSON.stringify(product)), // 깊은 복사
                스캔수량: scanQuantity,
                박스정보: boxInfo,
                _id: new mongoose.Types.ObjectId() // 새 ID 할당으로 쉽먼트 전용 항목 표시
            };
            
            // 쉽먼트용 항목으로 추가
            order.상품정보.push(newProduct);
        }
        
        // 원본 상품의 스캔수량 업데이트 (모든 박스의 스캔수량 합계)
        const updatedScannedItems = order.상품정보.filter(
            p => p.상품바코드 === barcode && p.박스정보
        );
        const updatedScannedTotal = updatedScannedItems.reduce((sum, p) => sum + (p.스캔수량 || 0), 0);
        
        // 원본 상품에 전체 스캔수량 반영
        order.상품정보[productIndex].스캔수량 = updatedScannedTotal;
        
        // 발주서의 총 스캔수량 업데이트 (모든 원본 상품의 스캔수량 합계)
        const totalUniqueScans = order.상품정보
            .filter(p => !p.박스정보) // 원본 상품만 선택
            .reduce((sum, p) => sum + (p.스캔수량 || 0), 0);
        
        order.스캔수량 = totalUniqueScans;
        
        // 저장
        await order.save();
        
        // 실시간 업데이트
        io.emit('scan-update', {
            orderNumber,
            productBarcode: barcode,
            boxInfo: boxInfo,
            newScanCount: updatedScannedTotal
        });
        
        // 전송할 응답 데이터 준비
        // 박스 정보가 있는 항목은 쉽먼트 페이지에서만 표시되도록 필터링
        const scanResponseOrder = JSON.parse(JSON.stringify(order));

        // rocket.html 페이지나 scan.html 페이지에서 호출된 경우 데이터 가공
        const referer = req.headers.referer || '';
        if (referer.includes('/rocket')) {
            // 중복 바코드 제거 및 스캔 수량 합산 (rocket 페이지용)
            const uniqueProducts = [];
            const processedBarcodes = new Set();
            
            // 원본 상품 항목 먼저 추가 (박스정보 없는 항목)
            scanResponseOrder.상품정보.filter(p => !p.박스정보).forEach(product => {
                uniqueProducts.push(product);
                processedBarcodes.add(product.상품바코드);
            });
            
            // 첫 번째 순회에서 처리하지 않은 상품 확인 (원본이 없는 경우)
            scanResponseOrder.상품정보.forEach(product => {
                if (!processedBarcodes.has(product.상품바코드)) {
                    // 이 바코드에 대한 원본 상품이 없는 경우, 박스정보를 제거하고 추가
                    const newProduct = {...product};
                    delete newProduct.박스정보;
                    uniqueProducts.push(newProduct);
                    processedBarcodes.add(product.상품바코드);
                }
            });
            
            // 응답에서 중복 제거된 상품 정보로 교체
            scanResponseOrder.상품정보 = uniqueProducts;
        } else if (referer.includes('/scan')) {
            // scan 페이지용 - 박스 정보가 포함된 모든 상품 목록 제공
            // 원본 상품(박스정보 없는)과 박스별 상품 모두 포함
            
            // 원본 상품 목록
            const originalProducts = scanResponseOrder.상품정보.filter(p => !p.박스정보);
            
            // 박스별 상품 목록 (정렬 및 그룹화)
            const boxProducts = scanResponseOrder.상품정보.filter(p => p.박스정보)
                .sort((a, b) => {
                    // 박스 번호 기준 정렬
                    const boxNumberA = a.박스정보.split('-')[0];
                    const boxNumberB = b.박스정보.split('-')[0];
                    return boxNumberA.localeCompare(boxNumberB);
                });
            
            // 모든 상품 목록 통합 (원본 + 박스별)
            scanResponseOrder.상품정보 = [...originalProducts, ...boxProducts];
        }
        
        res.json(scanResponseOrder);
    } catch (error) {
        console.error('바코드 스캔 처리 중 오류 발생:', error);
        res.status(500).json({ message: '바코드 스캔 처리 중 오류가 발생했습니다.' });
    }
});

// 스캔수량 업데이트 API
app.post('/api/scan/update', async (req, res) => {
    try {
        const { orderNumber, barcode, boxInfo, scanCount } = req.body;
        
        // 발주서 조회
        const order = await Order.findOne({ 발주번호: orderNumber });
        if (!order) {
            return res.status(404).json({ message: '발주서를 찾을 수 없습니다.' });
        }
        
        // 해당 상품 찾기 (박스정보가 있는 상품)
        const boxProductIndex = order.상품정보.findIndex(p => 
            p.상품바코드 === barcode && p.박스정보 === boxInfo
        );
        
        if (boxProductIndex === -1) {
            return res.status(404).json({ message: '해당 상품을 찾을 수 없습니다.' });
        }
        
        // 원본 상품 찾기 (박스정보가 없는 상품)
        const originalProductIndex = order.상품정보.findIndex(p => 
            p.상품바코드 === barcode && !p.박스정보
        );
        
        if (originalProductIndex === -1) {
            return res.status(404).json({ message: '원본 상품을 찾을 수 없습니다.' });
        }
        
        // 확정 수량 초과 체크
        const originalProduct = order.상품정보[originalProductIndex];
        const confirmedCount = originalProduct.확정수량 || 0;
        
        if (scanCount > confirmedCount) {
            return res.status(400).json({ message: '확정 수량을 초과할 수 없습니다.' });
        }
        
        // 스캔수량이 0이면 해당 박스 상품 삭제
        if (scanCount <= 0) {
            // 배열에서 해당 항목 제거
            order.상품정보.splice(boxProductIndex, 1);
        } else {
            // 박스 상품의 스캔수량 업데이트
            order.상품정보[boxProductIndex].스캔수량 = scanCount;
        }
        
        // 모든 박스의 스캔수량 합계 계산
        const totalBoxScanCount = order.상품정보
            .filter(p => p.상품바코드 === barcode && p.박스정보)
            .reduce((sum, p) => sum + (p.스캔수량 || 0), 0);
        
        // 원본 상품의 스캔수량 업데이트
        order.상품정보[originalProductIndex].스캔수량 = totalBoxScanCount;
        
        // 발주서의 총 스캔수량 업데이트
        const totalUniqueScans = order.상품정보
            .filter(p => !p.박스정보) // 원본 상품만 선택
            .reduce((sum, p) => sum + (p.스캔수량 || 0), 0);
        
        order.스캔수량 = totalUniqueScans;
        
        // 저장
        await order.save();
        
        res.json({ 
            message: scanCount <= 0 ? '항목이 삭제되었습니다.' : '스캔수량이 업데이트되었습니다.',
            deleted: scanCount <= 0
        });
    } catch (error) {
        console.error('스캔수량 업데이트 중 오류 발생:', error);
        res.status(500).json({ error: '스캔수량 업데이트에 실패했습니다.' });
    }
});

// 발주서 내보내기 API
app.post('/api/orders/export', async (req, res) => {
    try {
        const { orderNumbers } = req.body;
        const query = orderNumbers && orderNumbers.length > 0 
            ? { 발주번호: { $in: orderNumbers } }
            : {};

        const orders = await Order.find(query);
        
        // 드롭다운 옵션 정의
        const dropdownOptions = [
            "제조사 생산중단 혹은 공급사 취급중단 - 제품 리뉴얼/모델 변경",
            "제조사 생산중단 혹은 공급사 취급중단 - 시장 단종",
            "제조사 생산중단 혹은 공급사 취급중단 - 사업자변경",
            "협력사 재고부족 - 수요예측 오류",
            "협력사 재고부족 - 생산캐파 부족 (설비라인/원자재/인력/휴무… 등등)",
            "협력사 재고부족 - 품질적 이슈 (유해물질 발견 / 유통기한 미달)",
            "협력사 재고부족 - 재고 할당정책",
            "협력사 재고부족 - 수입상품 입고지연 (선적/통관지연)",
            "FC 입고기준 미달로 회송",
            "가격 이슈 (Price) - 매입가 인하 협상 중",
            "가격 이슈 (Price) - 매입가 인상 협상 중",
            "가격 이슈 (Price) - 쿠팡 최저가 매칭",
            "최소발주량 변경 필요 (MOQ)",
            "쿠팡 요청 미납",
            "시즌상품으로 다음 시즌전까지 생산 혹은 취급중단",
            "천재지변/재난과 같은 불가항력적인 사유로 미납",
            "업체 휴무",
            "재무 관련 사유",
            "FC 입고 이슈 - FC 슬롯 예약 불가",
            "FC 입고 이슈 - 밀크런 예약불가"
        ];

        // 데이터 준비
        const exportData = [];
        orders.forEach(order => {
            order.상품정보.forEach(product => {
                if (product.박스정보) return;
                
                exportData.push({
                    발주번호: order.발주번호,
                    물류센터: order.물류센터,
                    입고유형: product.입고유형 || '',
                    발주상태: product.발주상태 || '',
                    상품번호: product.상품번호,
                    상품바코드: product.상품바코드,
                    상품이름: product.상품이름,
                    발주수량: product.발주수량,
                    확정수량: product.스캔수량 || 0, // '확정수량' 열에 '스캔수량' 값을 입력
                    // 스캔수량: product.스캔수량 || 0, // 이 열은 제거됨
                    '유통(소비)기한': product['유통(소비)기한'] || '',
                    제조일자: product.제조일자 || '',
                    생산년도: product.생산년도 || '',
                    납품부족사유: product.납품부족사유 || '',
                    회송담당자: product.회송담당자 || '',
                    '회송담당자 연락처': product['회송담당자 연락처'] || '',
                    회송지주소: product.회송지주소 || '',
                    매입가: product.매입가 || 0,
                    공급가: product.공급가 || 0,
                    부가세: product.부가세 || 0,
                    '총발주 매입금': product['총발주 매입금'] || 0,
                    입고예정일: order.입고예정일 || '',
                    발주등록일시: product.발주등록일시 || '',
                    입고1: product.입고1 || '-',
                    입고2: product.입고2 || '-',
                    위치: product.위치 || '-'
                });
            });
        });

        // xlsx-populate를 사용하여 새 워크북 생성
        const workbook = await XlsxPopulate.fromBlankAsync();
        
        // 메인 시트 생성
        const mainSheet = workbook.sheet(0);
        mainSheet.name("발주리스트");

        // hiddenSheet 생성
        const hiddenSheet = workbook.addSheet("hiddenSheet");
        
        // hiddenSheet에 드롭다운 옵션 추가
        dropdownOptions.forEach((option, index) => {
            hiddenSheet.cell(index + 1, 1).value(option);
        });

        // 헤더 추가 (스캔수량 열 제거)
        const headers = [
            '발주번호', '물류센터', '입고유형', '발주상태', '상품번호', 
            '상품바코드', '상품이름', '발주수량', '확정수량', // '스캔수량' 헤더 제거
            '유통(소비)기한', '제조일자', '생산년도', '납품부족사유', '회송담당자',
            '회송담당자 연락처', '회송지주소', '매입가', '공급가', '부가세',
            '총발주 매입금', '입고예정일', '발주등록일시', '입고1', '입고2', '위치'
        ];

        // 헤더 행 추가
        headers.forEach((header, index) => {
            const cell = mainSheet.cell(1, index + 1);
            cell.value(header);
            cell.style("fill", {
                type: "solid",
                color: "D9D9D9" // 연한 회색
            });
        });

        // 데이터 행 추가
        exportData.forEach((row, rowIndex) => {
            const isQuantityMismatch = row.발주수량 !== row.확정수량; // '확정수량' 열이 이제 '스캔수량' 값을 가지므로, 발주수량과 비교
            
            Object.values(row).forEach((value, colIndex) => {
                const cell = mainSheet.cell(rowIndex + 2, colIndex + 1);
                cell.value(value);
                
                if (isQuantityMismatch) {
                    cell.style("fill", {
                        type: "solid",
                        color: "FFFF00" // 노란색
                    });
                }
            });
        });

        // '납품부족사유'는 13번째 열이므로 M열임
        const lastRow = exportData.length + 1;
        const dropdownRange = mainSheet.range(`M2:M${lastRow}`); 
        dropdownRange.dataValidation({
            type: 'list',
            formula1: 'hiddenSheet!$A$1:$A$20',
            allowBlank: true
        });

        hiddenSheet.hidden(true);

        let filename;
        if (orderNumbers && orderNumbers.length === 1) {
            filename = `발주리스트 확정 (${orderNumbers[0]}).xlsx`;
        } else if (orderNumbers && orderNumbers.length > 1) {
            filename = `발주리스트 확정 (${orderNumbers[0]} 외 ${orderNumbers.length - 1}건).xlsx`;
        } else {
            filename = `발주리스트 확정 (전체).xlsx`;
        }

        const buffer = await workbook.outputAsync();
        
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=${encodeURIComponent(filename)}`);
        res.send(buffer);

    } catch (error) {
        console.error('발주서 내보내기 중 오류:', error);
        res.status(500).json({ error: '서버 오류가 발생했습니다.' });
    }
});

app.get('/importChina', (req, res) => {
    res.sendFile(path.join(__dirname, 'importChina.html'));
});

// 중국입고 엑셀 파일 업로드 처리
app.post('/api/importChina/upload', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ message: '파일이 업로드되지 않았습니다.' });
        }

        const shipmentCode = req.body.shipmentCode;
        if (!shipmentCode) {
            return res.status(400).json({ message: '출고코드가 입력되지 않았습니다.' });
        }

        // 파일 버퍼에서 직접 읽기
        const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
        
        // Sheet3가 있는지 확인
        if (!workbook.SheetNames.includes('Sheet3')) {
            return res.status(400).json({ message: 'Sheet3를 찾을 수 없습니다.' });
        }

        const worksheet = workbook.Sheets['Sheet3'];
        const data = xlsx.utils.sheet_to_json(worksheet, { header: 'A' });

        // BR로 시작하는 박스만 필터링
        const filteredData = data.filter(row => {
            const boxName = row['B'];
            return boxName && boxName.toString().startsWith('BR');
        });

        // 새로운 데이터 저장 전에 기존 데이터 삭제 (동일 shipmentCode)
        await ChinaImport.deleteMany({ shipmentCode });
        
        // 새로운 데이터 저장
        const importData = filteredData.map(row => ({
            shipmentCode: shipmentCode,
            pallet: row['A'] || '',
            boxName: row['B'] || '',
            orderNumber: row['C'] || '',
            productName: row['H'] || '',
            quantity: row['J'] ? row['J'].toString() : '0',
            barcode: row['K'] || ''
        }));

        // 대량 삽입 (인덱스 활용)
        await ChinaImport.insertMany(importData, { ordered: true });

        res.json({ 
            message: '파일이 성공적으로 업로드되었습니다.',
            count: filteredData.length
        });
    } catch (error) {
        console.error('파일 처리 중 오류:', error);
        res.status(500).json({ message: '파일 처리 중 오류가 발생했습니다.' });
    }
});

// 중국입고 데이터 조회
app.get('/api/importChina/data', async (req, res) => {
    try {
        const data = await ChinaImport.find().sort({ boxName: 1 });
        res.json(data);
    } catch (error) {
        console.error('데이터 조회 중 오류:', error);
        res.status(500).json({ message: '데이터 조회 중 오류가 발생했습니다.' });
    }
});

// 중국입고 데이터 삭제
app.delete('/api/importChina/delete/:shipmentCode', async (req, res) => {
    try {
        const { shipmentCode } = req.params;
        await ChinaImport.deleteMany({ shipmentCode: shipmentCode });
        res.json({ message: '데이터가 성공적으로 삭제되었습니다.' });
    } catch (error) {
        console.error('데이터 삭제 중 오류:', error);
        res.status(500).json({ message: '데이터 삭제 중 오류가 발생했습니다.' });
    }
});

// 발주서 정리 API
app.post('/api/importChina/organize', async (req, res) => {
    try {
        // 1. 중국입고 데이터 가져오기
        const allChinaImports = await ChinaImport.find({});
        
        // 원본 데이터만 필터링 (availableOrders가 비어있거나 발주번호-센터-개수 형태가 아닌 데이터)
        const originalChinaImports = allChinaImports.filter(item => {
            const availableOrders = item.availableOrders || '';
            // availableOrders가 비어있거나, 발주번호-센터-개수 형태가 아닌 경우만 처리 대상
            return !availableOrders || !availableOrders.match(/^\d+-.*-\d+$/);
        });
        
        // 이미 처리된 출고 데이터는 그대로 유지
        const processedShipmentData = allChinaImports.filter(item => {
            const availableOrders = item.availableOrders || '';
            // 발주번호-센터-개수 형태인 데이터는 이미 처리된 것으로 간주
            return availableOrders && availableOrders.match(/^\d+-.*-\d+$/);
        });
        
        console.log(`CN 입고 정리: 총 ${allChinaImports.length}개 중 ${originalChinaImports.length}개 처리, ${processedShipmentData.length}개 기존 출고 데이터 유지`);
        
        // 2. 이미 출고된 수량을 바코드별, 발주번호별로 계산
        const existingShipmentMap = new Map();
        processedShipmentData.forEach(item => {
            const barcode = item.barcode;
            const availableOrders = item.availableOrders || '';
            const match = availableOrders.match(/^(\d+)-.*-(\d+)$/);
            
            if (match) {
                const orderNumber = match[1];
                const quantity = parseInt(match[2]) || 0;
                
                if (!existingShipmentMap.has(barcode)) {
                    existingShipmentMap.set(barcode, new Map());
                }
                
                const barcodeMap = existingShipmentMap.get(barcode);
                const currentQuantity = barcodeMap.get(orderNumber) || 0;
                barcodeMap.set(orderNumber, currentQuantity + quantity);
            }
        });
        
        // 3. 모든 바코드 추출 (중복 제거) - 원본 데이터에서만
        const uniqueBarcodes = [...new Set(originalChinaImports.map(item => item.barcode))];
        
        // 4. 필요한 바코드를 가진 발주서만 조회
        const orders = await Order.find({ 
            '상품정보.상품바코드': { $in: uniqueBarcodes } 
        });
        
        // 5. 바코드별 발주서 정보 맵 생성
        const orderProductMap = new Map();
        let newShipmentCount = 0;
        
        orders.forEach(order => {
            order.상품정보.forEach(product => {
                if (!product.상품바코드 || product.박스정보) return; // 박스정보가 있는 상품은 제외
                
                if (!orderProductMap.has(product.상품바코드)) {
                    orderProductMap.set(product.상품바코드, []);
                }
                
                // 실제 출고 가능 수량 계산: 발주수량 - 스캔수량 - 입고1 - 입고2
                const 스캔수량 = parseInt(product.스캔수량) || 0;
                const 입고1 = product.입고1 && product.입고1 !== '-' ? parseInt(product.입고1) || 0 : 0;
                const 입고2 = product.입고2 && product.입고2 !== '-' ? parseInt(product.입고2) || 0 : 0;
                const totalAvailableQuantity = product.확정수량 - 스캔수량 - 입고1 - 입고2;
                
                // 이미 출고된 수량 확인
                const existingQuantity = existingShipmentMap.has(product.상품바코드) && 
                                       existingShipmentMap.get(product.상품바코드).has(order.발주번호) ?
                                       existingShipmentMap.get(product.상품바코드).get(order.발주번호) : 0;
                
                // 실제 필요한 출고 수량 = 전체 출고 가능 수량 - 이미 출고된 수량
                const neededQuantity = Math.max(0, totalAvailableQuantity - existingQuantity);
                
                // 필요한 출고 수량이 있는 경우만 추가
                if (neededQuantity > 0) {
                    orderProductMap.get(product.상품바코드).push({
                        order: {
                            발주번호: order.발주번호,
                            물류센터: order.물류센터,
                            입고예정일: order.입고예정일
                        },
                        product: product,
                        availableQuantity: neededQuantity
                    });
                }
            });
        });
        
        // 6. 결과 배열 생성 - 기존 출고 데이터부터 추가
        const finalResults = [...processedShipmentData];
        
        // 7. 원본 중국입고 데이터만 처리
        for (const chinaImport of originalChinaImports) {
            const barcode = chinaImport.barcode;
            const totalQuantity = parseInt(chinaImport.quantity) || 0;
            
            // 해당 바코드의 발주서가 없거나 모든 발주서의 수량이 0인 경우 - 원래 데이터를 그대로 유지
            if (!orderProductMap.has(barcode) || orderProductMap.get(barcode).length === 0) {
                finalResults.push({
                    shipmentCode: chinaImport.shipmentCode,
                    pallet: chinaImport.pallet,
                    boxName: chinaImport.boxName,
                    orderNumber: chinaImport.orderNumber,
                    productName: chinaImport.productName,
                    quantity: chinaImport.quantity,
                    barcode: barcode,
                    availableOrders: chinaImport.availableOrders || ''
                });
                continue;
            }
            
            // 발주서 목록을 입고예정일 순으로 정렬
            const matchingEntries = [...orderProductMap.get(barcode)]
                .sort((a, b) => new Date(a.order.입고예정일) - new Date(b.order.입고예정일));
            
            let remainingQuantity = totalQuantity;
            let allocatedQuantity = 0;
            
            // 각 발주서에 대해 처리 - 출고될 부분만 새 데이터로 추가
            for (const entry of matchingEntries) {
                if (remainingQuantity <= 0) break;
                
                const assignQuantity = Math.min(remainingQuantity, entry.availableQuantity);
                
                if (assignQuantity > 0) {
                    // 출고 데이터만 새로 생성
                    finalResults.push({
                        shipmentCode: chinaImport.shipmentCode,
                        pallet: chinaImport.pallet,
                        boxName: chinaImport.boxName,
                        orderNumber: chinaImport.orderNumber,
                        productName: chinaImport.productName,
                        quantity: chinaImport.quantity,
                        barcode: barcode,
                        availableOrders: `${entry.order.발주번호}-${entry.order.물류센터}-${assignQuantity}`,
                        shippingDate: entry.order.입고예정일 || ''
                    });
                    
                    newShipmentCount++;
                    // 발주서의 가용 수량 감소
                    entry.availableQuantity -= assignQuantity;
                    remainingQuantity -= assignQuantity;
                    allocatedQuantity += assignQuantity;
                }
            }
            
            // 원래 데이터는 출고된 만큼 차감하여 유지 (빈 값으로 남겨둠)
            const finalQuantity = totalQuantity - allocatedQuantity;
            if (finalQuantity > 0) {
                finalResults.push({
                    shipmentCode: chinaImport.shipmentCode,
                    pallet: chinaImport.pallet,
                    boxName: chinaImport.boxName,
                    orderNumber: chinaImport.orderNumber,
                    productName: chinaImport.productName,
                    quantity: finalQuantity.toString(),
                    barcode: barcode,
                    availableOrders: chinaImport.availableOrders || '',
                    shippingDate: chinaImport.shippingDate || ''
                });
            }
        }
        
        // 8. 결과 저장
        await ChinaImport.deleteMany({});
        
        if (finalResults.length > 0) {
            await ChinaImport.insertMany(finalResults, { ordered: false });
        }
        
        console.log(`CN 입고 정리 완료: 총 ${finalResults.length}개 항목, 새 출고 데이터 ${newShipmentCount}개 생성`);
        res.json(finalResults);
    } catch (error) {
        console.error('발주서 정리 중 오류:', error);
        res.status(500).json({ error: '서버 오류가 발생했습니다.' });
    }
});

// 출고예정 업데이트 API
app.post('/api/importChina/updateAvailableOrders', async (req, res) => {
    try {
        const { shipmentCode, barcode, availableOrders } = req.body;
        
        if (!shipmentCode || !barcode) {
            return res.status(400).json({ error: '필수 데이터가 누락되었습니다.' });
        }

        const result = await ChinaImport.updateOne(
            { shipmentCode, barcode },
            { $set: { availableOrders } }
        );
        
        if (result.matchedCount === 0) {
            return res.status(404).json({ error: '해당 데이터를 찾을 수 없습니다.' });
        }
        
        res.json({ success: true });
    } catch (error) {
        console.error('Error:', error);
        res.status(500).json({ error: '데이터 업데이트 실패' });
    }
});

// 발주서 입고1 필드 업데이트 API
app.post('/api/orders/updateImport1', async (req, res) => {
    try {
        const updateData = req.body;
        
        if (!Array.isArray(updateData) || updateData.length === 0) {
            return res.status(400).json({ error: '유효하지 않은 데이터' });
        }

        // 중복된 발주번호와 바코드 항목을 합산하는 처리
        const consolidatedData = {};
        
        for (const item of updateData) {
            const { orderNumber, barcode, importValue } = item;
            
            if (!orderNumber || !barcode || !importValue) {
                console.error('필수 데이터 누락:', item);
                continue;
            }
            
            const key = `${orderNumber}:${barcode}`;
            if (!consolidatedData[key]) {
                consolidatedData[key] = {
                    orderNumber,
                    barcode,
                    importValue: parseInt(importValue) || 0
                };
            } else {
                // 기존 데이터에 현재 값을 더함
                consolidatedData[key].importValue += parseInt(importValue) || 0;
            }
        }
        
        // 합산된 데이터를 배열로 변환
        const mergedData = Object.values(consolidatedData);
        console.log(`입고1 업데이트: ${updateData.length}개 항목이 ${mergedData.length}개로 합산됨`);

        let updatedCount = 0;
        for (const item of mergedData) {
            const { orderNumber, barcode, importValue } = item;
            
            const order = await Order.findOne({ '발주번호': orderNumber });
            if (!order) {
                console.error('주문을 찾을 수 없음:', orderNumber);
                continue;
            }

            const product = order.상품정보.find(p => p.상품바코드 === barcode);
            if (!product) {
                console.error('상품을 찾을 수 없음:', barcode);
                continue;
            }

            // 기존 입고1 값이 있다면 합산, 없다면 새 값으로 설정
            const currentValue = product.입고1 && product.입고1 !== '-' ? parseInt(product.입고1) || 0 : 0;
            const newValue = currentValue + importValue;
            
            // 입고1 필드 업데이트
            product.입고1 = newValue.toString();
            await order.save();
            updatedCount++;
        }

        console.log(`입고1 업데이트 완료: 총 ${updatedCount}개 항목 업데이트됨`);
        res.json({ success: true, message: `${mergedData.length}개 항목이 성공적으로 업데이트되었습니다.` });
    } catch (error) {
        console.error('Error:', error);
        res.status(500).json({ error: '입고1 업데이트 실패' });
    }
});

// 발주서 입고2 필드 업데이트 API
app.post('/api/orders/updateImport2', async (req, res) => {
    try {
        const updateData = req.body;
        
        if (!Array.isArray(updateData) || updateData.length === 0) {
            return res.status(400).json({ error: '유효하지 않은 데이터' });
        }

        // 중복된 발주번호와 바코드 항목을 합산하는 처리
        const consolidatedData = {};
        
        for (const item of updateData) {
            const { orderNumber, barcode, importValue } = item;
            
            if (!orderNumber || !barcode || !importValue) {
                console.error('필수 데이터 누락:', item);
                continue;
            }
            
            const key = `${orderNumber}:${barcode}`;
            if (!consolidatedData[key]) {
                consolidatedData[key] = {
                    orderNumber,
                    barcode,
                    importValue: parseInt(importValue) || 0
                };
            } else {
                // 기존 데이터에 현재 값을 더함
                consolidatedData[key].importValue += parseInt(importValue) || 0;
            }
        }
        
        // 합산된 데이터를 배열로 변환
        const mergedData = Object.values(consolidatedData);
        console.log(`입고2 업데이트: ${updateData.length}개 항목이 ${mergedData.length}개로 합산됨`);

        let updatedCount = 0;
        for (const item of mergedData) {
            const { orderNumber, barcode, importValue } = item;
            
            const order = await Order.findOne({ '발주번호': orderNumber });
            if (!order) {
                console.error('주문을 찾을 수 없음:', orderNumber);
                continue;
            }

            const product = order.상품정보.find(p => p.상품바코드 === barcode);
            if (!product) {
                console.error('상품을 찾을 수 없음:', barcode);
                continue;
            }

            // 기존 입고2 값이 있다면 합산, 없다면 새 값으로 설정
            const currentValue = product.입고2 && product.입고2 !== '-' ? parseInt(product.입고2) || 0 : 0;
            const newValue = currentValue + importValue;
            
            // 입고2 필드 업데이트
            product.입고2 = newValue.toString();
            await order.save();
            updatedCount++;
        }

        console.log(`입고2 업데이트 완료: 총 ${updatedCount}개 항목 업데이트됨`);
        res.json({ success: true, message: `${mergedData.length}개 항목이 성공적으로 업데이트되었습니다.` });
    } catch (error) {
        console.error('Error:', error);
        res.status(500).json({ error: '입고2 업데이트 실패' });
    }
});

// 입고1/2 초기화 API
app.post('/api/orders/resetImport12', async (req, res) => {
    try {
        await Order.updateMany(
            {},
            { $set: { '상품정보.$[].입고1': '-', '상품정보.$[].입고2': '-' } }
        );
        
        res.json({ success: true });
    } catch (error) {
        console.error('Error:', error);
        res.status(500).json({ error: '초기화 실패' });
    }
});

// 상품관리 페이지 라우트 (구 재고관리)
app.get('/inventory', (req, res) => {
    res.sendFile(path.join(__dirname, 'inventory.html'));
});

// 재고관리 페이지 라우트 (발주서 스타일 재고 조회)
app.get('/stock', (req, res) => {
    res.sendFile(path.join(__dirname, 'stock.html'));
});

app.get('/stockScan', (req, res) => {
    res.sendFile(path.join(__dirname, 'stockScan.html'));
});

// 재고관리 > 재고준비 (발주서 대상 재고 출고배정, 회차 단위)
app.get('/stockPrepare', (req, res) => {
    res.sendFile(path.join(__dirname, 'stockPrepare.html'));
});

// 쉽먼트 > 쉽먼트 중국 — 1688-invoice 와우출고(위해 창고) 진행 상황 보기 전용 (관리자 전용, routes/rkWow.js /api/wow/view)
app.get('/shipmentChina', (req, res) => {
    res.sendFile(path.join(__dirname, 'shipmentChina.html'));
});

app.get('/shipScan', (req, res) => {
    res.sendFile(path.join(__dirname, 'shipScan.html'));
});

// 출고스캔 > 가상확정 (가상스캔 박스의 상품을 다 찾아왔다고 확인 — 발주번호-박스번호 스캔)
app.get('/virtualConfirm', (req, res) => {
    res.sendFile(path.join(__dirname, 'virtualConfirm.html'));
});

// CN입고 > 입고리스트 (엑셀 원본 적재)
app.get('/inboundList', (req, res) => {
    res.sendFile(path.join(__dirname, 'inboundList.html'));
});

// CN입고 > 입고정리 (추후 구현)
app.get('/inboundArrange', (req, res) => {
    res.sendFile(path.join(__dirname, 'inboundArrange.html'));
});

// 모바일 입고 — 폰으로 출고리스트를 한 장씩 넘기며 [스캔]/[없음] (헤더 📱)
app.get('/mobileInbound', (req, res) => {
    res.sendFile(path.join(__dirname, 'mobileInbound.html'));
});

// CN입고 > 재고정리
app.get('/stockArrange', (req, res) => {
    res.sendFile(path.join(__dirname, 'stockArrange.html'));
});

// 쿠팡 물류센터 페이지 라우트
app.get('/warehouse', (req, res) => {
    res.sendFile(path.join(__dirname, 'warehouse.html'));
});

// Supabase 클라이언트 초기화
const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY
);

// ========================================
// 판매데이터 - 쿠팡 재고 조회
// ========================================

// 상품명 정규화 함수
function normalizeProductName(name) {
    if (!name) return '';
    return name
        .replace(/아이엠몽|이유몽|아동|여성|여아|남아/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

app.post('/api/salesdata/coupang-stock', async (req, res) => {
    try {
        const { productNames } = req.body;

        if (!productNames || !Array.isArray(productNames) || productNames.length === 0) {
            return res.status(400).json({ error: '상품명 목록이 필요합니다.' });
        }

        console.log(`쿠팡 재고 조회 시작: ${productNames.length}개 상품`);

        const stockMap = {}; // 원본 상품명 -> stock
        const normalizedMap = {}; // 정규화된 이름 -> 원본 이름

        // 1단계: 상품명 정규화
        productNames.forEach(name => {
            const normalized = normalizeProductName(name);
            if (normalized) {
                normalizedMap[normalized] = name;
            }
        });

        const normalizedNames = Object.keys(normalizedMap);
        console.log(`정규화된 상품명: ${normalizedNames.length}개`);

        // 2단계: Supabase에서 모든 재고 데이터 가져오기 (페이지네이션)
        let allStocks = [];
        let page = 0;
        const pageSize = 1000;
        let hasMore = true;

        while (hasMore) {
            const { data, error } = await supabase
                .from('coupang_stocks')
                .select('product_name, qty')
                .range(page * pageSize, (page + 1) * pageSize - 1);

            if (error) {
                console.error('Supabase 조회 오류:', error);
                return res.status(500).json({ error: 'DB 조회 실패' });
            }

            if (data && data.length > 0) {
                allStocks = allStocks.concat(data);
                console.log(`페이지 ${page + 1} 조회 완료: ${data.length}개 (누적: ${allStocks.length}개)`);
                hasMore = data.length === pageSize;
                page++;
            } else {
                hasMore = false;
            }
        }

        console.log(`Supabase 전체 재고 데이터: ${allStocks.length}개`);

        // 3단계: 정규화된 이름으로 정확 매칭
        const matched = new Set();
        if (allStocks) {
            allStocks.forEach(item => {
                const normalizedDbName = normalizeProductName(item.product_name);

                // 정확히 일치하는 경우
                if (normalizedMap[normalizedDbName]) {
                    const originalName = normalizedMap[normalizedDbName];
                    stockMap[originalName] = item.qty;
                    matched.add(normalizedDbName);
                }
            });
        }

        console.log(`1단계 정확 매칭: ${matched.size}개`);

        // 4단계: 매칭 실패한 상품 - 포함 검색 (includes)
        const unmatchedNames = normalizedNames.filter(name => !matched.has(name));
        console.log(`2단계 포함 검색 대상: ${unmatchedNames.length}개`);

        if (unmatchedNames.length > 0 && allStocks) {
            for (const normalized of unmatchedNames) {
                // 포함 검색
                const found = allStocks.find(item => {
                    const normalizedDbName = normalizeProductName(item.product_name);
                    return normalizedDbName.includes(normalized) || normalized.includes(normalizedDbName);
                });

                if (found) {
                    const originalName = normalizedMap[normalized];
                    stockMap[originalName] = found.qty;
                    matched.add(normalized);
                }
            }
        }

        console.log(`최종 매칭 완료: ${Object.keys(stockMap).length}개`);

        res.json({
            success: true,
            stocks: stockMap,
            stats: {
                total: productNames.length,
                matched: Object.keys(stockMap).length,
                unmatched: productNames.length - Object.keys(stockMap).length
            }
        });

    } catch (error) {
        console.error('쿠팡 재고 조회 오류:', error);
        res.status(500).json({ error: '서버 오류가 발생했습니다.' });
    }
});
console.log('✅ Supabase 연결 성공');

// ==================== 쿠팡 물류센터 API ====================

// 물류센터 목록 조회
app.get('/api/warehouse/centers', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('coupang_centers')
            .select('*')
            .order('center', { ascending: true });

        if (error) throw error;

        res.json(data || []);
    } catch (error) {
        console.error('물류센터 조회 오류:', error);
        res.status(500).json({ error: '물류센터 목록을 불러오는데 실패했습니다.' });
    }
});

// 물류센터 추가 (직접추가)
app.post('/api/warehouse/centers', async (req, res) => {
    try {
        const { center, contact, address, note } = req.body;

        if (!center || !contact || !address) {
            return res.status(400).json({ error: '필수 항목을 입력해주세요.' });
        }

        // 중복 체크
        const { data: existing } = await supabase
            .from('coupang_centers')
            .select('center')
            .eq('center', center)
            .single();

        if (existing) {
            return res.json({ duplicate: true, center });
        }

        // 데이터 추가
        const { data, error } = await supabase
            .from('coupang_centers')
            .insert([{ center, contact, address }])
            .select();

        if (error) throw error;

        res.json({ success: true, data });
    } catch (error) {
        console.error('물류센터 추가 오류:', error);
        res.status(500).json({ error: '물류센터 추가에 실패했습니다.' });
    }
});

// 물류센터 수정
app.put('/api/warehouse/centers/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { center, contact, address, note } = req.body;

        if (!center || !contact || !address) {
            return res.status(400).json({ error: '필수 항목을 입력해주세요.' });
        }

        // 중복 체크 (자기 자신 제외)
        const { data: existing } = await supabase
            .from('coupang_centers')
            .select('id, center')
            .eq('center', center)
            .neq('id', id)
            .single();

        if (existing) {
            return res.json({ duplicate: true, center });
        }

        // 데이터 수정
        const { data, error } = await supabase
            .from('coupang_centers')
            .update({ center, contact, address })
            .eq('id', id)
            .select();

        if (error) throw error;

        res.json({ success: true, data });
    } catch (error) {
        console.error('물류센터 수정 오류:', error);
        res.status(500).json({ error: '물류센터 수정에 실패했습니다.' });
    }
});

// 물류센터 삭제
app.delete('/api/warehouse/centers', async (req, res) => {
    try {
        const { ids } = req.body;

        if (!ids || ids.length === 0) {
            return res.status(400).json({ error: '삭제할 항목을 선택해주세요.' });
        }

        const { error } = await supabase
            .from('coupang_centers')
            .delete()
            .in('id', ids);

        if (error) throw error;

        res.json({ success: true, deleted: ids.length });
    } catch (error) {
        console.error('물류센터 삭제 오류:', error);
        res.status(500).json({ error: '물류센터 삭제에 실패했습니다.' });
    }
});

// 엑셀 업로드
app.post('/api/warehouse/centers/upload', async (req, res) => {
    try {
        const { centers } = req.body;

        console.log('업로드 요청 받음, 데이터 개수:', centers?.length);

        if (!centers || centers.length === 0) {
            return res.status(400).json({ error: '업로드할 데이터가 없습니다.' });
        }

        // 기존 물류센터 목록 조회
        console.log('기존 물류센터 조회 시작...');
        const { data: existingCenters, error: selectError } = await supabase
            .from('coupang_centers')
            .select('center');

        if (selectError) {
            console.error('Supabase 조회 오류:', selectError);
            throw selectError;
        }

        console.log('기존 물류센터 개수:', existingCenters?.length || 0);

        const existingNames = new Set((existingCenters || []).map(c => c.center));
        const duplicates = [];
        const toAdd = [];

        centers.forEach(center => {
            if (existingNames.has(center.center)) {
                duplicates.push(center.center);
            } else {
                // 중복 제거 (동일한 물류센터가 엑셀 내에 여러번 있는 경우)
                if (!toAdd.find(item => item.center === center.center)) {
                    toAdd.push({
                        center: center.center,
                        contact: center.contact,
                        address: center.address
                    });
                    existingNames.add(center.center); // 다음 루프에서 중복으로 처리하도록
                }
            }
        });

        console.log('추가할 항목:', toAdd.length, '중복 항목:', duplicates.length);

        // 중복되지 않은 항목만 추가
        if (toAdd.length > 0) {
            console.log('Supabase에 데이터 삽입 시작...');
            const { error: insertError } = await supabase
                .from('coupang_centers')
                .insert(toAdd);

            if (insertError) {
                console.error('Supabase 삽입 오류:', insertError);
                throw insertError;
            }
            console.log('삽입 완료');
        }

        res.json({
            success: true,
            added: toAdd.length,
            duplicates: duplicates.length > 0 ? duplicates : null
        });
    } catch (error) {
        console.error('엑셀 업로드 오류 상세:', error);
        console.error('오류 스택:', error.stack);
        res.status(500).json({
            error: '엑셀 업로드에 실패했습니다.',
            detail: error.message
        });
    }
});

// ==================== 쿠팡 물류센터 API 끝 ====================

// 재고 데이터 모델
const inventorySchema = new mongoose.Schema({
    skuId: String,
    name: String,
    barcode: String,
    orderStatus: String,
    quantity: { type: String, default: '-' },
    location: { type: String, default: '-' },
    lastUpdate: { type: Date, default: Date.now }
});

const Inventory = mongoose.model('Inventory', inventorySchema);

// 재고 목록 조회 API
app.get('/api/inventory/list', async (req, res) => {
    try {
        const inventory = await Inventory.find({});
        res.json(inventory);
    } catch (error) {
        console.error('재고 목록 조회 중 오류:', error);
        res.status(500).json({ error: '재고 목록을 불러오는 중 오류가 발생했습니다.' });
    }
});

// 엑셀 파일 업로드 API
app.post('/api/inventory/upload', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: '파일이 업로드되지 않았습니다.' });
        }

        // 파일 버퍼에서 직접 읽기
        const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
        const worksheet = workbook.Sheets[workbook.SheetNames[0]];
        const data = xlsx.utils.sheet_to_json(worksheet, { header: 'A' });

        // 1행(헤더)을 제외하고 2행부터 데이터 처리
        const dataRows = data.slice(1);

        // 기존 데이터 조회
        const existingInventory = await Inventory.find({});
        const existingSkuIds = new Set(existingInventory.map(item => item.skuId));

        // 새 데이터 삽입 (중복 SKU ID 제외)
        const inventoryData = [];
        for (const row of dataRows) {
            const skuId = row['A'] || '';
            if (skuId && !existingSkuIds.has(skuId)) {
                inventoryData.push({
                    skuId: skuId,
                    name: row['C'] || '',
                    barcode: row['D'] || '',
                    orderStatus: row['E'] || '',
                    quantity: '-',
                    location: '-'
                });
                existingSkuIds.add(skuId);
            }
        }

        if (inventoryData.length > 0) {
            await Inventory.insertMany(inventoryData);
        }

        res.json({ 
            success: true, 
            message: '재고 데이터가 성공적으로 업로드되었습니다.',
            added: inventoryData.length
        });
    } catch (error) {
        console.error('재고 데이터 업로드 중 오류:', error);
        res.status(500).json({ error: '재고 데이터 업로드 중 오류가 발생했습니다.' });
    }
});

// 단종 워드 문서 생성 API
app.post('/api/inventory/generate-discontinue-doc', async (req, res) => {
    try {
        const { items } = req.body;
        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: '선택된 항목이 없습니다.' });
        }

        const PizZip = require('pizzip');
        const templatePath = path.join(__dirname, '단종공문.docx');

        // 템플릿 파일 읽기
        const content = fs.readFileSync(templatePath);
        const zip = new PizZip(content);

        // document.xml 읽기
        const docXmlFile = zip.file('word/document.xml');
        if (!docXmlFile) {
            console.error('word/document.xml을 찾을 수 없습니다.');
            return res.status(500).json({ error: '템플릿 파일 구조가 올바르지 않습니다.' });
        }
        let docXml = docXmlFile.asText();

        // 오늘 날짜를 "2025 .  01 . 07" 형식으로 생성
        const today = new Date();
        const year = today.getFullYear();
        const month = String(today.getMonth() + 1).padStart(2, '0');
        const day = String(today.getDate()).padStart(2, '0');
        const dateString = `${year} .  ${month} . ${day}`;

        // 날짜 교체 (2023 .  03 . 06 패턴)
        docXml = docXml.replace(/\d{4} \.\s+\d{2} \. \d{2}/g, dateString);

        // "sku 입력" 텍스트를 찾아서 SKU ID들로 교체
        // 여러 개인 경우 Word XML 줄바꿈(<w:br/>)으로 구분
        // XML에서 "sku"와 " 입력"이 분리되어 있으므로 패턴 매칭
        const skuReplacement = items.map(item => escapeXml(item.skuId || '')).join('<w:br/>');
        docXml = docXml.replace(/<w:t>sku<\/w:t><\/w:r><w:proofErr w:type="spellEnd"\/><w:r><w:rPr><w:rFonts w:eastAsiaTheme="minorHAnsi" w:hint="eastAsia"\/><w:bCs\/><w:szCs w:val="20"\/><\/w:rPr><w:t xml:space="preserve"> 입력<\/w:t>/g, `<w:t>${skuReplacement}</w:t>`);

        // "상품명 입력" 텍스트를 찾아서 상품명들로 교체
        // 여러 개인 경우 Word XML 줄바꿈(<w:br/>)으로 구분
        const productNameReplacement = items.map(item => escapeXml(item.productName || '')).join('<w:br/>');
        docXml = docXml.replace(/상품명 입력/g, productNameReplacement);

        // 수정된 document.xml을 zip에 다시 넣기
        zip.file('word/document.xml', docXml);

        // 새 docx 파일 생성
        const buf = zip.generate({
            type: 'nodebuffer',
            compression: 'DEFLATE'
        });

        // 파일 다운로드 응답
        const filename = encodeURIComponent('단종공문.docx');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${filename}`);
        res.send(buf);

    } catch (error) {
        console.error('워드 문서 생성 중 오류:', error);
        res.status(500).json({ error: '문서 생성 중 오류가 발생했습니다.' });
    }
});

// XML 특수문자 이스케이프 함수
function escapeXml(text) {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

// 선택된 재고 데이터 삭제 API
app.post('/api/inventory/delete-selected', async (req, res) => {
    try {
        const { skuIds } = req.body;
        if (!Array.isArray(skuIds) || skuIds.length === 0) {
            return res.status(400).json({ error: '삭제할 항목이 선택되지 않았습니다.' });
        }

        await Inventory.deleteMany({ skuId: { $in: skuIds } });
        res.json({ success: true, message: '선택된 재고 데이터가 성공적으로 삭제되었습니다.' });
    } catch (error) {
        console.error('재고 데이터 삭제 중 오류:', error);
        res.status(500).json({ error: '재고 데이터 삭제 중 오류가 발생했습니다.' });
    }
});

// 재고 검색 API
app.post('/api/inventory/search', async (req, res) => {
    try {
        const { orderStatus, searchTerm } = req.body;
        const query = {};

        // 발주가능상태 필터링
        if (orderStatus) {
            query.orderStatus = orderStatus;
        }

        // 검색어가 있는 경우 SKU ID, 바코드, 상품명에서 검색
        // 콤마(,)로 구분된 여러 검색어 지원
        if (searchTerm) {
            const searchTerms = searchTerm.split(',').map(term => term.trim()).filter(term => term);

            if (searchTerms.length > 0) {
                const orConditions = [];

                searchTerms.forEach(term => {
                    orConditions.push(
                        { skuId: new RegExp(term, 'i') },
                        { barcode: new RegExp(term, 'i') },
                        { name: new RegExp(term, 'i') }
                    );
                });

                query.$or = orConditions;
            }
        }

        const results = await Inventory.find(query);
        res.json(results);
    } catch (error) {
        console.error('재고 검색 중 오류:', error);
        res.status(500).json({ error: '재고 검색 중 오류가 발생했습니다.' });
    }
});

// 로케이션 업데이트 API
app.post('/api/inventory/update-location', async (req, res) => {
    try {
        const { skuId, location } = req.body;
        if (!skuId) {
            return res.status(400).json({ error: 'SKU ID가 필요합니다.' });
        }

        const result = await Inventory.updateOne(
            { skuId: skuId },
            { $set: { location: location } }
        );

        if (result.modifiedCount === 0) {
            return res.status(404).json({ error: '해당 SKU ID를 찾을 수 없습니다.' });
        }

        res.json({ success: true, message: '로케이션이 성공적으로 업데이트되었습니다.' });
    } catch (error) {
        console.error('로케이션 업데이트 중 오류:', error);
        res.status(500).json({ error: '로케이션 업데이트 중 오류가 발생했습니다.' });
    }
});

// 바코드로 위치 정보 조회 API
app.post('/api/inventory/locations', async (req, res) => {
    try {
        const { barcodes } = req.body;
        
        if (!Array.isArray(barcodes) || barcodes.length === 0) {
            return res.status(400).json({ error: '바코드 목록이 제공되지 않았습니다.' });
        }

        console.log('위치 정보 조회 요청');

        // 바코드 목록에 해당하는 재고 데이터 조회
        const inventoryItems = await Inventory.find({ barcode: { $in: barcodes } });

        // 결과 형식 변환: [{ barcode: '123', location: 'A-1' }, ...]
        const locations = inventoryItems.map(item => ({
            barcode: item.barcode,
            location: item.location || '-'
        }));

        res.json(locations);
    } catch (error) {
        console.error('위치 정보 조회 중 오류:', error);
        res.status(500).json({ error: '위치 정보 조회 중 오류가 발생했습니다.' });
    }
});

// 바코드-로케이션 엑셀 업로드 API
app.post('/api/inventory/upload-locations', async (req, res) => {
    try {
        const { items } = req.body;
        
        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: '업로드할 데이터가 없습니다.' });
        }

        console.log(`로케이션 업로드: 총 ${items.length}개 데이터 처리 시작`);
        let updatedCount = 0;
        let processedCount = 0;

        // 각 항목에 대해 로케이션 업데이트
        for (const item of items) {
            processedCount++;
            if (processedCount % 100 === 0) {
                console.log(`처리 진행 중: ${processedCount}/${items.length} (${Math.round(processedCount/items.length*100)}%)`);
            }
            
            if (!item.barcode || !item.location) continue;

            // 해당 바코드를 가진 모든 인벤토리 항목 찾기
            const result = await Inventory.updateMany(
                { barcode: item.barcode },
                { $set: { location: item.location } }
            );

            if (result.modifiedCount > 0) {
                updatedCount += result.modifiedCount;
            }
        }
        
        console.log(`로케이션 업로드 완료: 총 ${updatedCount}개 항목 업데이트됨`);

        res.json({ 
            success: true, 
            message: '위치 정보가 성공적으로 업데이트되었습니다.',
            updated: updatedCount
        });
    } catch (error) {
        console.error('위치 정보 업로드 중 오류:', error);
        res.status(500).json({ error: '위치 정보 업로드 중 오류가 발생했습니다.' });
    }
});

// 직접 등록 API
app.post('/api/inventory/register', async (req, res) => {
    try {
        const { skuId, name, barcode, orderStatus, quantity, location } = req.body;
        
        // 필수 필드 검증
        if (!name || !barcode) {
            return res.status(400).json({ 
                success: false, 
                error: '상품명과 바코드는 필수 입력 항목입니다.'
            });
        }
        
        // 기존 SKU ID 또는 바코드 중복 체크
        const existingItem = await Inventory.findOne({
            $or: [
                { skuId: skuId },
                { barcode: barcode }
            ]
        });
        
        if (existingItem) {
            let errorMessage = '';
            if (existingItem.skuId === skuId) {
                errorMessage = '이미 등록된 SKU ID입니다.';
            } else {
                errorMessage = '이미 등록된 바코드입니다.';
            }
            return res.status(400).json({ success: false, error: errorMessage });
        }
        
        // 새 상품 등록
        const newItem = new Inventory({
            skuId: skuId,
            name: name,
            barcode: barcode,
            orderStatus: orderStatus || '정상',
            quantity: quantity || '-',
            location: location || '-',
            lastUpdate: new Date()
        });
        
        await newItem.save();
        
        res.json({
            success: true,
            message: '상품이 성공적으로 등록되었습니다.',
            item: newItem
        });
    } catch (error) {
        console.error('상품 등록 중 오류:', error);
        res.status(500).json({ 
            success: false, 
            error: '상품 등록 중 오류가 발생했습니다.' 
        });
    }
});

// 스캔 기록 삭제 API
app.post('/api/scan/delete', async (req, res) => {
    try {
        const { orderNumber, barcode } = req.body;
        
        // 발주서 찾기
        const order = await Order.findOne({ 발주번호: orderNumber });
        if (!order) {
            return res.status(404).json({ message: '발주서를 찾을 수 없습니다.' });
        }

        // 상품 찾기
        const product = order.상품정보.find(p => p.상품바코드 === barcode && !p.박스정보);
        if (!product) {
            return res.status(404).json({ message: '상품을 찾을 수 없습니다.' });
        }

        // 스캔 수량 초기화
        product.스캔수량 = 0;

        // 박스 정보가 있는 상품들의 스캔 수량도 초기화
        order.상품정보
            .filter(p => p.상품바코드 === barcode && p.박스정보)
            .forEach(p => {
                p.스캔수량 = 0;
            });

        // 발주서 저장
        await order.save();

        // 실시간 업데이트
        io.emit('scan-update', {
            orderNumber: order.발주번호,
            message: '스캔 기록이 삭제되었습니다.'
        });

        res.json({ message: '스캔 기록이 삭제되었습니다.' });
    } catch (error) {
        console.error('스캔 기록 삭제 중 오류 발생:', error);
        res.status(500).json({ message: '스캔 기록 삭제 중 오류가 발생했습니다.' });
    }
});

// 박스 정보 수정 API
app.post('/api/scan/updateBox', async (req, res) => {
    try {
        const { orderNumber, oldBoxNumber, oldBoxSize, newBoxNumber, newBoxSize } = req.body;
        
        // 발주서 조회
        const order = await Order.findOne({ 발주번호: orderNumber });
        if (!order) {
            return res.status(404).json({ message: '발주서를 찾을 수 없습니다.' });
        }
        
        // 기존 박스 정보
        const oldBoxInfo = `${oldBoxNumber}-${oldBoxSize}`;
        const newBoxInfo = `${newBoxNumber}-${newBoxSize}`;
        
        // 같은 박스번호가 이미 존재하는지 확인 (자기 자신 제외)
        const hasDuplicate = order.상품정보.some(product => 
            product.박스정보 && 
            product.박스정보.split('-')[0] === newBoxNumber && 
            product.박스정보 !== oldBoxInfo
        );
        
        if (hasDuplicate) {
            return res.status(400).json({ message: '이미 존재하는 박스번호입니다.' });
        }
        
        // 박스 정보 업데이트
        order.상품정보.forEach(product => {
            if (product.박스정보 === oldBoxInfo) {
                product.박스정보 = newBoxInfo;
            }
        });
        
        // 저장
        await order.save();
        
        // 실시간 업데이트
        io.emit('scan-update', {
            orderNumber: order.발주번호,
            message: '박스 정보가 업데이트되었습니다.'
        });
        
        res.json({ message: '박스 정보가 성공적으로 수정되었습니다.' });
    } catch (error) {
        console.error('박스 정보 수정 중 오류 발생:', error);
        res.status(500).json({ message: '박스 정보 수정 중 오류가 발생했습니다.' });
    }
});

// 발주서 위치 정보 업데이트 API
app.post('/api/orders/update-location', async (req, res) => {
    try {
        const { orderNumber, barcode, location } = req.body;
        console.log('위치 정보 업데이트 요청', orderNumber, barcode);

        const order = await Order.findOne({ 발주번호: orderNumber });
        if (!order) {
            console.error('발주서를 찾을 수 없음:', orderNumber);
            return res.status(404).json({ error: '발주서를 찾을 수 없습니다.' });
        }

        // 상품 정보 업데이트
        const productIndex = order.상품정보.findIndex(p => p.상품바코드 === barcode);
        if (productIndex === -1) {
            console.error('상품을 찾을 수 없음:', barcode);
            return res.status(404).json({ error: '상품을 찾을 수 없습니다.' });
        }

        order.상품정보[productIndex].위치 = location;

        await order.save();
        console.log('위치 정보 업데이트 완료');
        res.json({ success: true });
    } catch (error) {
        console.error('위치 정보 업데이트 중 오류:', error);
        res.status(500).json({ error: '위치 정보 업데이트 중 오류가 발생했습니다.' });
    }
});

// 신규 발주서 등록 페이지
app.get('/newOrder', (req, res) => {
    res.sendFile(path.join(__dirname, 'newOrder.html'));
});
// 신규 발주서 가상버전 — 배정(재고+입고) → 가상스캔 → 박스라벨 (docs/plan-neworder-virtual.md)
app.get('/newOrderV', (req, res) => {
    res.sendFile(path.join(__dirname, 'newOrderVirtual.html'));
});

// 엑셀 파일 분석 API (메모리에만 저장)
app.post('/api/orders/parse-excel', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ message: '파일이 없습니다.' });
        }

        const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
        
        // 여기에 엑셀 파일 분석 로직 구현
        // 실제 저장은 하지 않고 분석 결과만 반환
        
        // 예시 분석 로직
        const orders = [];
        const sheetNames = workbook.SheetNames;
        
        for (const sheetName of sheetNames) {
            const worksheet = workbook.Sheets[sheetName];
            const json = xlsx.utils.sheet_to_json(worksheet);
            
            if (json.length > 0) {
                // 발주서 정보 분석 및 구조화
                // 여기서는 간단한 예시만 제공하며, 실제 로직은 기존 코드를 참고하여 구현해야 함
                const orderNumber = json[0].발주번호 || `ORDER-${Date.now()}`;
                const center = json[0].물류센터 || '미지정';
                const expectedDate = json[0].입고예정일 || new Date().toISOString().split('T')[0];
                
                const orderProducts = json.map(row => ({
                    상품번호: row.상품번호 || '',
                    상품바코드: row.상품바코드 || '',
                    상품이름: row.상품이름 || '',
                    발주수량: row.발주수량 || 0,
                    확정수량: row.확정수량 || row.발주수량 || 0,
                    스캔수량: 0,
                    위치: ''
                }));
                
                orders.push({
                    발주번호: orderNumber,
                    물류센터: center,
                    입고예정일: expectedDate,
                    상품수: orderProducts.length,
                    발주수량: orderProducts.reduce((sum, p) => sum + p.발주수량, 0),
                    확정수량: orderProducts.reduce((sum, p) => sum + p.확정수량, 0),
                    스캔수량: 0,
                    상품정보: orderProducts
                });
            }
        }
        
        return res.status(200).json({ orders });
    } catch (error) {
        console.error('엑셀 파일 분석 오류:', error);
        return res.status(500).json({ message: '엑셀 파일 분석 중 오류가 발생했습니다.' });
    }
});

// 발주서 등록 API (실제 DB에 저장)
app.post('/api/orders/register', async (req, res) => {
    try {
        const { orders } = req.body;
        if (!orders || !Array.isArray(orders) || orders.length === 0) {
            return res.status(400).json({ message: '등록할 발주서 정보가 없습니다.' });
        }

        let registered = 0;
        let duplicates = 0;

        for (const order of orders) {
            // 중복 체크
            const existingOrder = await Order.findOne({ 발주번호: order.발주번호 });
            if (existingOrder) {
                duplicates++;
                continue;
            }

            // 새 발주서 저장
            const newOrder = new Order(order);
            await newOrder.save();
            registered++;
        }

        return res.status(200).json({ registered, duplicates });
    } catch (error) {
        console.error('발주서 등록 오류:', error);
        return res.status(500).json({ message: '발주서 등록 중 오류가 발생했습니다.' });
    }
});

// 바코드로 상품 정보 조회 API
app.get('/api/products/barcode/:barcode', async (req, res) => {
    try {
        const barcode = req.params.barcode;
        console.log('바코드로 상품 정보 조회 요청:', barcode);
        
        // 모든 발주서 가져오기 (더 효율적인 검색을 위해)
        const allOrders = await Order.find({});
        console.log(`전체 발주서 개수:`, allOrders.length);
        
        // 모든 발주서의 모든 상품을 검색
        let foundProduct = null;
        
        // 각 발주서에서 상품 찾기
        for (const order of allOrders) {
            // 원본 상품 중 해당 바코드를 가진 상품 찾기
            const product = order.상품정보.find(p => p.상품바코드 === barcode && !p.박스정보);
            if (product) {
                console.log('원본 상품 정보 발견:', product.상품이름);
                foundProduct = product;
                break;
            }
        }
        
        // 원본 상품에서 찾지 못한 경우 박스정보가 있는 상품 중에서 찾기
        if (!foundProduct) {
            for (const order of allOrders) {
                const product = order.상품정보.find(p => p.상품바코드 === barcode);
                if (product) {
                    console.log('박스정보가 있는 상품 발견:', product.상품이름);
                    foundProduct = product;
                    break;
                }
            }
        }
        
        // 상품을 찾은 경우
        if (foundProduct) {
            return res.json({
                상품바코드: foundProduct.상품바코드,
                상품이름: foundProduct.상품이름,
                상품번호: foundProduct.상품번호 || ''
            });
        }
        
        // 상품을 찾지 못한 경우
        console.log(`${barcode}에 대한 상품 정보를 찾을 수 없음`);
        return res.status(404).json({ message: "해당 바코드의 상품을 찾을 수 없습니다." });
    } catch (error) {
        console.error('바코드로 상품 조회 중 오류 발생:', error);
        res.status(500).json({ error: '상품 정보를 조회하는데 실패했습니다.' });
    }
});

app.get('/api/importChina', async (req, res) => {
    try {
        const data = await ChinaImport.find({}, {
            shipmentCode: 1,
            pallet: 1,
            boxName: 1,
            orderNumber: 1,
            productName: 1,
            quantity: 1,
            barcode: 1,
            availableOrders: 1,
            shippingDate: 1,
            _id: 0
        }).sort({ boxName: 1, barcode: 1 });
        
        console.log(`조회된 데이터: 총 ${data.length}개 항목`);
        res.json(data);
    } catch (error) {
        console.error('Error fetching data:', error);
        res.status(500).json({ error: '데이터 조회 중 오류가 발생했습니다.' });
    }
});

// 발주서 입고일 변경 API
app.post('/api/orders/update-date', async (req, res) => {
    try {
        const { orderNumbers, newDate } = req.body;
        
        if (!Array.isArray(orderNumbers) || orderNumbers.length === 0) {
            return res.status(400).json({ 
                success: false, 
                message: '변경할 발주서가 선택되지 않았습니다.' 
            });
        }
        
        if (!newDate || !/^\d{8}$/.test(newDate)) {
            return res.status(400).json({ 
                success: false, 
                message: '올바른 날짜 형식이 아닙니다. YYYYMMDD 형식으로 입력해주세요.' 
            });
        }
        
        // 발주서 입고예정일 업데이트
        const result = await Order.updateMany(
            { 발주번호: { $in: orderNumbers } },
            { $set: { 입고예정일: newDate } }
        );
        
        res.json({
            success: true,
            message: '입고일이 성공적으로 변경되었습니다.',
            updatedCount: result.modifiedCount
        });
    } catch (error) {
        console.error('입고일 변경 중 오류 발생:', error);
        res.status(500).json({ success: false, message: '입고일 변경 중 오류가 발생했습니다.' });
    }
});

// 발주서 물류센터 변경 API
app.post('/api/orders/update-center', async (req, res) => {
    try {
        const { orderNumbers, newCenter } = req.body;
        console.log('물류센터 변경 요청:', { orderNumbers, newCenter });
        
        if (!Array.isArray(orderNumbers) || orderNumbers.length === 0) {
            return res.status(400).json({ 
                success: false, 
                message: '변경할 발주서가 선택되지 않았습니다.' 
            });
        }
        
        if (!newCenter || newCenter.trim() === '') {
            return res.status(400).json({ 
                success: false, 
                message: '변경할 물류센터 정보가 없습니다.' 
            });
        }
        
        // 발주서 물류센터 업데이트
        const result = await Order.updateMany(
            { 발주번호: { $in: orderNumbers } },
            { $set: { 물류센터: newCenter } }
        );
        
        console.log('물류센터 변경 결과:', result);
        
        res.json({
            success: true,
            message: '물류센터가 성공적으로 변경되었습니다.',
            updatedCount: result.modifiedCount
        });
    } catch (error) {
        console.error('물류센터 변경 중 오류 발생:', error);
        res.status(500).json({ success: false, message: '물류센터 변경 중 오류가 발생했습니다.' });
    }
});

// 물류센터 목록 가져오기 API
app.get('/api/orders/logistics-centers', async (req, res) => {
    try {
        // 고유한 물류센터 목록 가져오기
        const centers = await Order.distinct('물류센터');
        res.json({ success: true, centers });
    } catch (error) {
        console.error('물류센터 목록 가져오기 중 오류 발생:', error);
        res.status(500).json({ success: false, error: '물류센터 목록을 가져오는 중 오류가 발생했습니다.' });
    }
});

// 신규발주서 엑셀 파일 업로드 처리
app.post('/api/neworder/upload', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: '파일이 업로드되지 않았습니다.' });
        }

        // 파일 버퍼에서 직접 읽기
        const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
        const worksheet = workbook.Sheets[workbook.SheetNames[0]];
        const data = xlsx.utils.sheet_to_json(worksheet, { header: 'A' });

        // 1행(헤더)을 제외하고 2행부터 데이터 처리
        const dataRows = data.slice(1);

        // 발주번호로 그룹화
        const groupedData = {};
        dataRows.forEach(row => {
            const orderNumber = row['A']; // 발주번호
            if (!orderNumber) return;

            if (!groupedData[orderNumber]) {
                groupedData[orderNumber] = {
                    발주번호: orderNumber,
                    입고예정일: row['U'] || '', // 입고예정일 (U열로 수정)
                    물류센터: row['B'] || '', // 물류센터
                    상품수: 0,
                    발주수량: 0,
                    확정수량: 0,
                    스캔수량: 0,
                    상품정보: []
                };
            }
            groupedData[orderNumber].상품수++;
            groupedData[orderNumber].발주수량 += parseInt(row['H']) || 0; // 발주수량
            groupedData[orderNumber].확정수량 += parseInt(row['I']) || 0; // 확정수량
            
            // 상품 정보 추가 (A~V열 모두 저장)
            groupedData[orderNumber].상품정보.push({
                상품번호: row['E'] || '', // 상품번호
                상품바코드: row['F'] || '', // 상품바코드
                상품이름: row['G'] || '', // 상품명
                발주수량: parseInt(row['H']) || 0, // 발주수량
                확정수량: parseInt(row['I']) || 0, // 확정수량
                스캔수량: 0, // 초기 스캔수량은 0
                '유통(소비)기한': row['J'] || '', // 유통(소비)기한
                제조일자: row['K'] || '', // 제조일자
                생산년도: row['L'] || '', // 생산년도
                납품부족사유: row['M'] || '', // 납품부족사유
                회송담당자: row['N'] || '', // 회송담당자
                '회송담당자 연락처': row['O'] || '', // 회송담당자 연락처
                회송지주소: row['P'] || '', // 회송지주소
                매입가: parseFloat(row['Q']) || 0, // 매입가
                공급가: parseFloat(row['R']) || 0, // 공급가
                부가세: parseFloat(row['S']) || 0, // 부가세
                '총발주 매입금': parseFloat(row['T']) || 0, // 총발주 매입금
                입고유형: row['C'] || '', // 입고유형
                발주상태: row['D'] || '', // 발주상태
                발주등록일시: row['V'] || '' // 발주등록일시
            });
        });

        // 중복 체크 및 저장
        const duplicateOrders = [];
        const newOrders = [];
        
        for (const orderNumber in groupedData) {
            const existingOrder = await NewOrder.findOne({ 발주번호: orderNumber });
            if (existingOrder) {
                duplicateOrders.push(orderNumber);
            } else {
                newOrders.push(groupedData[orderNumber]);
            }
        }

        // 새로운 발주서만 저장
        if (newOrders.length > 0) {
            await NewOrder.insertMany(newOrders);
        }

        // 응답 메시지 구성
        let message = '';
        if (newOrders.length > 0) {
            message += `${newOrders.length}개의 신규발주서가 추가되었습니다.`;
        }
        if (duplicateOrders.length > 0) {
            message += `\n다음 발주서는 이미 존재합니다:\n${duplicateOrders.join(', ')}`;
        }

        res.json({ 
            message: message,
            added: newOrders.length,
            duplicates: duplicateOrders
        });

    } catch (error) {
        console.error('파일 처리 중 오류 발생:', error);
        res.status(500).json({ error: '파일 처리 중 오류가 발생했습니다.' });
    }
});

// Add after the existing '/api/orders' endpoint
// 신규 발주서 목록 가져오기
app.get('/api/neworders', async (req, res) => {
    try {
        const orders = await NewOrder.find().sort({ 입고예정일: 1, 물류센터: 1, 발주번호: 1 });
        res.json(orders);
    } catch (error) {
        console.error('신규 발주서 목록 조회 중 오류 발생:', error);
        res.status(500).json({ error: '신규 발주서 목록을 불러오는데 실패했습니다.' });
    }
});

// Add the newOrders delete endpoint
app.post('/api/neworders/delete', async (req, res) => {
    try {
        const { orderNumbers, password } = req.body;
        
        // 패스워드 검증
        if (password !== 'djajskek1!') {
            return res.status(403).json({ error: '패스워드가 올바르지 않습니다.' });
        }
        
        await NewOrder.deleteMany({ 발주번호: { $in: orderNumbers } });
        res.json({ message: '발주서가 성공적으로 삭제되었습니다.' });
    } catch (error) {
        console.error('신규 발주서 삭제 실패:', error);
        res.status(500).json({ error: '신규 발주서 삭제에 실패했습니다.' });
    }
});

// 신규 발주서 내보내기 API
app.post('/api/neworders/export', async (req, res) => {
    try {
        const { orderNumbers } = req.body;
        const query = orderNumbers && orderNumbers.length > 0 
            ? { 발주번호: { $in: orderNumbers } }
            : {};

        const orders = await NewOrder.find(query);
        
        // 드롭다운 옵션 정의
        const dropdownOptions = [
            "제조사 생산중단 혹은 공급사 취급중단 - 제품 리뉴얼/모델 변경",
            "제조사 생산중단 혹은 공급사 취급중단 - 시장 단종",
            "제조사 생산중단 혹은 공급사 취급중단 - 사업자변경",
            "협력사 재고부족 - 수요예측 오류",
            "협력사 재고부족 - 생산캐파 부족 (설비라인/원자재/인력/휴무… 등등)",
            "협력사 재고부족 - 품질적 이슈 (유해물질 발견 / 유통기한 미달)",
            "협력사 재고부족 - 재고 할당정책",
            "협력사 재고부족 - 수입상품 입고지연 (선적/통관지연)",
            "FC 입고기준 미달로 회송",
            "가격 이슈 (Price) - 매입가 인하 협상 중",
            "가격 이슈 (Price) - 매입가 인상 협상 중",
            "가격 이슈 (Price) - 쿠팡 최저가 매칭",
            "최소발주량 변경 필요 (MOQ)",
            "쿠팡 요청 미납",
            "시즌상품으로 다음 시즌전까지 생산 혹은 취급중단",
            "천재지변/재난과 같은 불가항력적인 사유로 미납",
            "업체 휴무",
            "재무 관련 사유",
            "FC 입고 이슈 - FC 슬롯 예약 불가",
            "FC 입고 이슈 - 밀크런 예약불가"
        ];

        // 데이터 준비
        const exportData = [];
        orders.forEach(order => {
            order.상품정보.forEach(product => {
                if (product.박스정보) return;
                
                exportData.push({
                    발주번호: order.발주번호,
                    물류센터: order.물류센터,
                    입고유형: product.입고유형 || '',
                    발주상태: product.발주상태 || '',
                    상품번호: product.상품번호,
                    상품바코드: product.상품바코드,
                    상품이름: product.상품이름,
                    발주수량: product.발주수량,
                    확정수량: product.스캔수량 || 0,
                    '유통(소비)기한': product['유통(소비)기한'] || '',
                    제조일자: product.제조일자 || '',
                    생산년도: product.생산년도 || '',
                    납품부족사유: product.납품부족사유 || '',
                    회송담당자: product.회송담당자 || '',
                    '회송담당자 연락처': product['회송담당자 연락처'] || '',
                    회송지주소: product.회송지주소 || '',
                    매입가: product.매입가 || 0,
                    공급가: product.공급가 || 0,
                    부가세: product.부가세 || 0,
                    '총발주 매입금': product['총발주 매입금'] || 0,
                    입고예정일: order.입고예정일 || '',
                    발주등록일시: product.발주등록일시 || '',
                    입고1: product.입고1 || '-',
                    입고2: product.입고2 || '-',
                    위치: product.위치 || '-'
                });
            });
        });

        // xlsx-populate를 사용하여 새 워크북 생성
        const workbook = await XlsxPopulate.fromBlankAsync();
        
        // 메인 시트 생성
        const mainSheet = workbook.sheet(0);
        mainSheet.name("신규발주리스트");

        // hiddenSheet 생성
        const hiddenSheet = workbook.addSheet("hiddenSheet");
        
        // hiddenSheet에 드롭다운 옵션 추가
        dropdownOptions.forEach((option, index) => {
            hiddenSheet.cell(index + 1, 1).value(option);
        });

        // 헤더 추가
        const headers = [
            '발주번호', '물류센터', '입고유형', '발주상태', '상품번호', 
            '상품바코드', '상품이름', '발주수량', '확정수량', '유통(소비)기한',
            '제조일자', '생산년도', '납품부족사유', '회송담당자', '회송담당자 연락처',
            '회송지주소', '매입가', '공급가', '부가세', '총발주 매입금',
            '입고예정일', '발주등록일시', '입고1', '입고2', '위치'
        ];

        // 헤더 행 추가
        headers.forEach((header, index) => {
            mainSheet.cell(1, index + 1).value(header);
        });

        // 데이터 행 추가
        exportData.forEach((row, rowIndex) => {
            Object.values(row).forEach((value, colIndex) => {
                mainSheet.cell(rowIndex + 2, colIndex + 1).value(value);
            });
        });

        // M열(13번째 열)에 드롭다운 추가
        const lastRow = exportData.length + 1;
        const dropdownRange = mainSheet.range(`M2:M${lastRow}`);
        dropdownRange.dataValidation({
            type: 'list',
            formula1: 'hiddenSheet!$A$1:$A$20', // hiddenSheet의 A1:A20 범위를 참조
            allowBlank: true
        });

        // hiddenSheet를 숨김 처리
        hiddenSheet.hidden(true);

        // 파일명 생성
        let filename;
        if (orderNumbers && orderNumbers.length === 1) {
            filename = `신규발주리스트 (${orderNumbers[0]}).xlsx`;
        } else if (orderNumbers && orderNumbers.length > 1) {
            filename = `신규발주리스트 (${orderNumbers[0]} 외 ${orderNumbers.length - 1}건).xlsx`;
        } else {
            filename = `신규발주리스트 (전체).xlsx`;
        }

        // 엑셀 파일 생성
        const buffer = await workbook.outputAsync();
        
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=${encodeURIComponent(filename)}`);
        res.send(buffer);

    } catch (error) {
        console.error('신규 발주서 내보내기 중 오류:', error);
        res.status(500).json({ error: '서버 오류가 발생했습니다.' });
    }
});

// 신규 발주서 위치 정보 업데이트 API
app.post('/api/neworders/update-location', async (req, res) => {
    try {
        const { orderNumber, barcode, location } = req.body;
        console.log('신규 발주서 위치 정보 업데이트', orderNumber, barcode);

        const order = await NewOrder.findOne({ 발주번호: orderNumber });
        if (!order) {
            console.error('발주서를 찾을 수 없음:', orderNumber);
            return res.status(404).json({ error: '발주서를 찾을 수 없습니다.' });
        }

        // 상품 정보 업데이트
        const productIndex = order.상품정보.findIndex(p => p.상품바코드 === barcode);
        if (productIndex === -1) {
            console.error('상품을 찾을 수 없음:', barcode);
            return res.status(404).json({ error: '상품을 찾을 수 없습니다.' });
        }

        order.상품정보[productIndex].위치 = location;

        await order.save();
        console.log('위치 정보 업데이트 완료');
        res.json({ success: true });
    } catch (error) {
        console.error('위치 정보 업데이트 중 오류:', error);
        res.status(500).json({ error: '위치 정보 업데이트 중 오류가 발생했습니다.' });
    }
});

// 신규 발주서 배치 위치 정보 업데이트 API
app.post('/api/neworders/batch-update-location', async (req, res) => {
    try {
        const { updates } = req.body;
        
        if (!Array.isArray(updates) || updates.length === 0) {
            return res.status(400).json({ error: '업데이트할 데이터가 없습니다.' });
        }
        
        console.log(`배치 위치 업데이트: ${updates.length}개 항목 처리`);
        
        let successCount = 0;
        // 주문 번호로 그룹화하여 DB 호출 최소화
        const orderGroups = {};
        
        // 주문 번호별로 그룹화
        updates.forEach(update => {
            if (!orderGroups[update.orderNumber]) {
                orderGroups[update.orderNumber] = [];
            }
            orderGroups[update.orderNumber].push(update);
        });
        
        // 각 주문별로 처리
        for (const orderNumber in orderGroups) {
            const orderUpdates = orderGroups[orderNumber];
            
            // 주문 조회는 한 번만 수행
            const order = await NewOrder.findOne({ 발주번호: orderNumber });
            if (!order) continue;
            
            let modified = false;
            
            // 해당 주문의 모든 업데이트 처리
            for (const update of orderUpdates) {
                const productIndex = order.상품정보.findIndex(p => p.상품바코드 === update.barcode);
                if (productIndex === -1) continue;
                
                order.상품정보[productIndex].위치 = update.location;
                modified = true;
                successCount++;
            }
            
            // 변경된 경우에만 저장
            if (modified) {
                await order.save();
            }
        }
        
        console.log(`배치 위치 업데이트 완료: ${successCount}개 항목 업데이트`);
        res.json({ success: true, updated: successCount });
    } catch (error) {
        console.error('배치 위치 정보 업데이트 중 오류:', error);
        res.status(500).json({ error: '배치 위치 정보 업데이트 중 오류가 발생했습니다.' });
    }
});

// 신규 발주서를 기존 발주서로 등록하는 API
app.post('/api/neworders/register', async (req, res) => {
    try {
        const { orderNumbers } = req.body;
        
        if (!Array.isArray(orderNumbers) || orderNumbers.length === 0) {
            return res.status(400).json({ 
                message: '등록할 발주서가 선택되지 않았습니다.' 
            });
        }
        
        // 선택된 신규 발주서 가져오기
        const newOrders = await NewOrder.find({ 발주번호: { $in: orderNumbers } });
        
        if (newOrders.length === 0) {
            return res.status(404).json({ 
                message: '등록할 발주서를 찾을 수 없습니다.' 
            });
        }
        
        // 등록 결과 트래킹
        let registered = 0;
        let duplicates = 0;
        let errors = [];
        
        // 각 발주서에 대해 처리
        for (const newOrder of newOrders) {
            try {
                // 기존 발주서에 중복 체크
                const existingOrder = await Order.findOne({ 발주번호: newOrder.발주번호 });
                
                if (existingOrder) {
                    duplicates++;
                    continue;
                }
                
                // 새 발주서 객체 생성 (NewOrder와 동일한 스키마 사용)
                const orderToSave = new Order({
                    발주번호: newOrder.발주번호,
                    입고예정일: newOrder.입고예정일,
                    물류센터: newOrder.물류센터,
                    상품수: newOrder.상품수,
                    발주수량: newOrder.발주수량,
                    확정수량: newOrder.확정수량,
                    스캔수량: newOrder.스캔수량,
                    상품정보: newOrder.상품정보
                });
                
                // 저장
                await orderToSave.save();
                registered++;
                
                // 등록 성공 후 신규 발주서에서 삭제 (옵션)
                // await NewOrder.deleteOne({ 발주번호: newOrder.발주번호 });
            } catch (error) {
                console.error(`발주서 ${newOrder.발주번호} 등록 중 오류:`, error);
                errors.push(newOrder.발주번호);
            }
        }
        
        // 결과 메시지 구성
        let message = '';
        if (registered > 0) {
            message += `${registered}개의 발주서가 성공적으로 등록되었습니다.`;
        }
        if (duplicates > 0) {
            message += `\n${duplicates}개의 발주서는 이미 존재합니다.`;
        }
        if (errors.length > 0) {
            message += `\n${errors.length}개의 발주서 등록 중 오류가 발생했습니다.`;
        }
        
        res.json({
            message,
            registered,
            duplicates,
            errors
        });
    } catch (error) {
        console.error('발주서 등록 중 오류:', error);
        res.status(500).json({ message: '서버 오류가 발생했습니다.' });
    }
});

// ✅ 상품부족 API - 바코드 기준 발주수량 vs 스캔수량 부족 데이터 조회
// 읽기 재시도 — 일시적 네트워크 오류(TLS 연결 끊김 등)는 같은 요청을 다시 보낸다. 읽기라 반복해도 안전하다.
//   3번 모두 실패하면 그 오류를 그대로 돌려준다 (부르는 쪽이 실패로 처리 — 일부만 쓰지 않는다)
const READ_TRIES = 3;
async function readPage(makeQuery) {
    let lastError = null;
    for (let i = 0; i < READ_TRIES; i++) {
        try {
            const r = await makeQuery();
            if (!r.error) return r;
            lastError = r.error;
        } catch (e) {
            lastError = e;
        }
        if (i < READ_TRIES - 1) await new Promise((ok) => setTimeout(ok, 400 * (i + 1)));
    }
    return { data: null, error: lastError, count: null };
}
// 1000행씩 끝까지 (각 페이지는 readPage 로 재시도). buildQuery 는 정렬까지 붙인 새 쿼리를 매번 만든다
async function pageAllRetry(buildQuery) {
    const all = [];
    for (let from = 0; ; from += 1000) {
        const { data, error } = await readPage(() => buildQuery().range(from, from + 999));
        if (error) throw error;
        all.push(...(data || []));
        if (!data || data.length < 1000) break;
    }
    return all;
}

app.get('/api/shortage', async (req, res) => {
    try {
        // 0단계: 기간 (2026-10-28) — 발주등록일시(registered_at)의 한국 날짜로 거른다. 형식이 틀린 값은 조건 없음으로 본다.
        //   예전엔 발주서를 전부 읽은 뒤 메모리에서 걸렀다. 처리완료 발주서까지 보이게 되면서 읽는 양이 7배라
        //   DB 조회 단계에서 바로 건다 (끝 날짜는 그날 23:59:59 까지 = 다음 날 00:00 미만).
        const YMD = /^\d{4}-\d{2}-\d{2}$/;
        const startDate = YMD.test(String(req.query.startDate || '')) ? String(req.query.startDate) : null;
        const endDate = YMD.test(String(req.query.endDate || '')) ? String(req.query.endDate) : null;
        const kstDayStart = (ymd, addDays = 0) => {
            const d = new Date(ymd + 'T00:00:00Z');
            d.setUTCDate(d.getUTCDate() + addDays);
            return d.toISOString().slice(0, 10) + 'T00:00:00+09:00';
        };

        const rkShared = require('./routes/rkShared');

        // 바코드 조각 조회 공통 — 1000행 넘으면 페이지를 이어 읽는다.
        // ⚠ 페이지를 나눠 읽으므로 반드시 id 로 정렬 (정렬이 없으면 페이지 사이에 행이 겹치거나 빠질 수 있다)
        // 오류가 나면 던진다 (2026-10-28) — 예전엔 그때까지 읽은 행만 돌려줘서 스캔·재고·이우 수량이 조용히 덜 잡힐 수 있었다.
        //   핵심 수치(스캔·재고·이우)는 실패하면 조회 전체를 실패로, 보조 열(C예상·주간)은 경고와 함께 비운다.
        const pagedQuery = async (build, errLabel) => {
            const out = []; let from = 0; const PAGE = 1000;
            while (true) {
                const { data, error } = await readPage(() => build().order('id', { ascending: true }).range(from, from + PAGE - 1));
                if (error) { console.error(errLabel, error); throw new Error(errLabel + ' ' + (error.message || error.code || '')); }
                if (!data || data.length === 0) break;
                out.push(...data);
                if (data.length < PAGE) break;
                from += PAGE;
            }
            return out;
        };
        const POOL = 4;   // 조각 조회 동시 개수

        // 1단계: 발주서(처리완료 포함) + 재고정리(잔여) 원천 3테이블을 동시에 조회
        //   처리완료(DONE) 발주서도 집계한다 (2026-10-28 — 끝난 발주도 발주는 발주). 기간은 상품 행 조회에 바로 건다.
        //   재고정리 3테이블은 발주서와 무관하므로 여기서 같이 읽어 두고 5.7단계(잔여 열)에서 쓴다.
        //   실패해도 상품부족 조회 전체를 막지 않는다 (기존: 잔여 집계만 비우고 계속).
        const cnPromise = Promise.all([
            pageAllRetry(() => supabase.from('rk_cn_shipment_items').select('id, barcode, quantity, product_name').order('id', { ascending: true })),
            pageAllRetry(() => supabase.from('rk_cn_shipping').select('shipment_item_id, ship_qty').order('id', { ascending: true })),
            pageAllRetry(() => supabase.from('rk_cn_stock_arranges').select('shipment_item_id, qty').order('id', { ascending: true })),
        ]).then(([items, shipping, arranges]) => ({ items, shipping, arranges }), (err) => ({ err }));
        const orders = await loadOrdersForShortage();

        // 발주서 상품 — 기간 안의 행만, 필요한 열만. 행이 많아(3.8만) 개수를 먼저 세고 페이지를 동시에 읽는다.
        //   순서는 예전 listOrdersFull 과 같다 (입고예정일 › 물류센터 › 발주번호, 발주서 안에서는 상품 행 id 순)
        //   — 같은 바코드의 상품번호·상품이름은 먼저 나온 행 값을 쓰므로 순서가 바뀌면 표시값이 달라진다.
        async function loadOrdersForShortage() {
            const ITEM_COLS = 'id, order_id, barcode, product_number, product_name, order_qty, scanned_qty, box_info';
            const itemQuery = (cols, opts) => {
                let q = supabase.from('rk_order_items').select(cols, opts);
                if (startDate) q = q.gte('registered_at', kstDayStart(startDate));
                if (endDate) q = q.lt('registered_at', kstDayStart(endDate, 1));
                return q;
            };
            const PAGE = 1000;
            const { count, error: cntErr } = await readPage(() => itemQuery('id', { count: 'exact', head: true }));
            if (cntErr) throw cntErr;
            const pageNos = Array.from({ length: Math.ceil((count || 0) / PAGE) }, (_, i) => i);
            const pages = await rkShared.chunkedPool(pageNos, 1, async ([n]) => {
                const { data, error } = await readPage(() => itemQuery(ITEM_COLS).order('id', { ascending: true }).range(n * PAGE, n * PAGE + PAGE - 1));
                if (error) throw error;
                return [data || []];
            }, 6);
            const items = pages.flat();
            // 세는 사이에 새로 들어온 행 — 마지막 페이지 뒤를 이어 읽는다
            for (let from = pageNos.length * PAGE; ; from += PAGE) {
                const { data, error } = await readPage(() => itemQuery(ITEM_COLS).order('id', { ascending: true }).range(from, from + PAGE - 1));
                if (error) throw error;
                items.push(...(data || []));
                if (!data || data.length < PAGE) break;
            }
            const byOrder = new Map();
            const seenItem = new Set();   // 페이지 경계에서 행이 겹쳐 읽혀도 한 번만
            for (const it of items) {
                if (seenItem.has(it.id)) continue;
                seenItem.add(it.id);
                if (!byOrder.has(it.order_id)) byOrder.set(it.order_id, []);
                byOrder.get(it.order_id).push(it);
            }
            if (!byOrder.size) return [];
            const headers = await pageAllRetry(() => supabase.from('rk_orders')
                .select('id, order_number, logistics_center, arrival_date')
                .order('arrival_date', { ascending: true })
                .order('logistics_center', { ascending: true })
                .order('order_number', { ascending: true })
                .order('id', { ascending: true }));
            return headers.filter(h => byOrder.has(h.id)).map(h => ({
                발주번호: h.order_number == null ? '' : String(h.order_number),
                물류센터: h.logistics_center == null ? '' : String(h.logistics_center),
                상품정보: byOrder.get(h.id).sort((a, b) => a.id - b.id).map(it => {
                    const p = {
                        상품번호: it.product_number == null ? '' : it.product_number,
                        상품바코드: it.barcode == null ? '' : it.barcode,
                        상품이름: it.product_name == null ? '' : it.product_name,
                        발주수량: it.order_qty,
                        스캔수량: it.scanned_qty,
                    };
                    if (it.box_info) p.박스정보 = it.box_info;
                    return p;
                }),
            }));
        }

        // 2단계: 상품바코드 기준으로 그룹화 (기간 필터 적용)
        const barcodeMap = new Map();
        // 집계 대상이 된 (발주번호|바코드) 조합. 출고스캔 합산을 이 범위로 제한한다.
        // 바코드만으로 합치면 삭제된 발주서에 남은 스캔까지 섞여 FAIL 이 음수가 된다.
        const validPairs = new Set();

        // 처리완료(DONE) 발주서도 집계한다 — 발주수량·출고스캔 모두 (기간은 1단계에서 이미 걸렀다)
        orders.forEach(orderObj => {
            const processedBarcodes = new Set();

            // 박스정보 없는 원본 상품만 대상 (중복 방지 - /api/orders와 동일한 로직)
            orderObj.상품정보.filter(p => !p.박스정보).forEach(product => {
                const barcode = product.상품바코드;
                if (!barcode || processedBarcodes.has(barcode)) return;
                processedBarcodes.add(barcode);
                validPairs.add(orderObj.발주번호 + '|' + barcode);

                if (barcodeMap.has(barcode)) {
                    const existing = barcodeMap.get(barcode);
                    existing.총발주수량 += Number(product.발주수량) || 0;
                    existing.총스캔수량 += Number(product.스캔수량) || 0;
                    if (!existing.발주번호목록.includes(orderObj.발주번호)) {
                        existing.발주번호목록.push(orderObj.발주번호);
                    }
                    if (orderObj.물류센터 && !existing.물류센터목록.includes(orderObj.물류센터)) {
                        existing.물류센터목록.push(orderObj.물류센터);
                    }
                } else {
                    barcodeMap.set(barcode, {
                        상품바코드: barcode,
                        상품번호: product.상품번호 || '',
                        상품이름: product.상품이름 || '',
                        총발주수량: Number(product.발주수량) || 0,
                        총스캔수량: Number(product.스캔수량) || 0,
                        발주번호목록: [orderObj.발주번호],
                        물류센터목록: orderObj.물류센터 ? [orderObj.물류센터] : []
                    });
                }
            });

            // 원본이 없는 바코드 처리 (박스정보만 있는 경우)
            orderObj.상품정보.forEach(product => {
                const barcode = product.상품바코드;
                if (!barcode || processedBarcodes.has(barcode)) return;
                processedBarcodes.add(barcode);
                validPairs.add(orderObj.발주번호 + '|' + barcode);

                if (barcodeMap.has(barcode)) {
                    const existing = barcodeMap.get(barcode);
                    existing.총발주수량 += Number(product.발주수량) || 0;
                    existing.총스캔수량 += Number(product.스캔수량) || 0;
                    if (!existing.발주번호목록.includes(orderObj.발주번호)) {
                        existing.발주번호목록.push(orderObj.발주번호);
                    }
                    if (orderObj.물류센터 && !existing.물류센터목록.includes(orderObj.물류센터)) {
                        existing.물류센터목록.push(orderObj.물류센터);
                    }
                } else {
                    barcodeMap.set(barcode, {
                        상품바코드: barcode,
                        상품번호: product.상품번호 || '',
                        상품이름: product.상품이름 || '',
                        총발주수량: Number(product.발주수량) || 0,
                        총스캔수량: Number(product.스캔수량) || 0,
                        발주번호목록: [orderObj.발주번호],
                        물류센터목록: orderObj.물류센터 ? [orderObj.물류센터] : []
                    });
                }
            });
        });

        // 2.5~6단계 조회 (2026-10-28 동시 실행) — 모두 발주서 바코드 목록만 있으면 되므로 한꺼번에 시작한다.
        //   주간예상(4단계)만 상품정보의 SKU 가 필요해 상품정보 조회가 끝나면 이어서 시작한다.
        //   핵심 수치(출고스캔·상품정보·이우·재고·재고정리 잔여)는 하나라도 실패하면 조회 전체를 실패로 돌린다 — 틀린 숫자를 보여 주지 않는다.
        //   보조 열(C예상·주간 발주내역)은 실패하면 그 열을 비우고 X-Shortage-Warn 헤더로 알린다. 위해는 X-Weihai-Error (위해 값 null).
        //   상품정보(rk_inventories)는 발주서에 나온 바코드만 읽는다 (바코드는 테이블 내 유일)
        //   재고 = rk_stocks 바코드별 합 (qty NULL이면 미집계, 전부 NULL/데이터없음 → 비움(null))
        //     ⚠ 재고예약(rk_shipping_list source=재고 status=출고예정)을 빼면 안 된다.
        //        재고준비로 예약하는 순간 rk_stocks 에서 이미 즉시 차감되기 때문이다.
        //        (routes/rkShippingList.js 의 '준비된 만큼 rk_stocks 즉시 차감' — note='재고준비 출고배정')
        //        즉 rk_stocks.qty 자체가 이미 "예약분을 뺀 가용 재고"라, 또 빼면 이중차감이 된다.
        //        배정 로직도 같은 전제로 avail = rk_stocks.qty 를 그대로 쓴다.
        const bcAll = [...barcodeMap.keys()].filter(Boolean);
        const warnings = [];
        const now = new Date();
        const cutoff14 = new Date(now); cutoff14.setDate(cutoff14.getDate() - 14);
        const cutoff28 = new Date(now); cutoff28.setDate(cutoff28.getDate() - 28);
        const cutoff42 = new Date(now); cutoff42.setDate(cutoff42.getDate() - 42);
        const cutoff56 = new Date(now); cutoff56.setDate(cutoff56.getDate() - 56);

        const invP = rkShared.chunkedPool(bcAll, 200, (batch) => pageAllRetry(
            () => supabase.from('rk_inventories').select('barcode, sku_id, img, purchase_price, yiwu_order').in('barcode', batch).order('id', { ascending: true })), POOL);
        const [scanRows, invRows, forecastRows, yiwuRows, stockRows, weihai, cnStock, histRows, cn] = await Promise.all([
            rkShared.chunkedPool(bcAll, 200, (batch) => pagedQuery(
                () => supabase.from('rk_ship_box_items').select('order_number, barcode, qty').in('barcode', batch),
                'rk_ship_box_items 조회 오류:'), POOL),
            invP,
            // 4단계: 주간예상 — 상품정보의 SKU 로 (200개씩)
            invP.then((rows) => {
                const skus = [...new Set(rows.filter(r => r.barcode && r.sku_id).map(r => r.sku_id))];
                return rkShared.chunkedPool(skus, 200, async (batch) => {
                    const { data, error } = await readPage(() => supabase.from('coupang_weekly_forecast')
                        .select('sku, forecast_0w, forecast_2w').in('sku', batch));
                    if (error) throw new Error('coupang_weekly_forecast ' + (error.message || error.code || ''));
                    return data || [];
                }, POOL);
            }).catch((forecastErr) => {
                console.error('주간예상 데이터 조회 실패:', forecastErr);
                warnings.push('C예상(쿠팡 주간예상)을 불러오지 못했습니다');
                return [];
            }),
            // 5.5단계: 이우 = yiwu_br_orders 바코드별 (order_qty − cancel_qty)
            rkShared.chunkedPool(bcAll, 50, (batch) => pagedQuery(
                () => supabase.from('yiwu_br_orders').select('barcode, order_qty, cancel_qty').in('barcode', batch),
                'yiwu_br_orders 조회 오류:'), POOL),
            // 5.6단계: 재고
            rkShared.chunkedPool(bcAll, 200, (batch) => pagedQuery(
                () => supabase.from('rk_stocks').select('barcode, qty').in('barcode', batch),
                'rk_stocks 조회 오류:'), POOL),
            // 5.55단계: 위해 🛒 장바구니 · 📦 주문 (purchase-agent DB, immongbr) — routes/rkWeihai.js
            weihaiQtyByBarcode(bcAll).catch((weihaiErr) => {
                console.error('위해 주문·장바구니 조회 실패:', weihaiErr);
                return { err: weihaiErr.message || String(weihaiErr) };
            }),
            // 5.65단계: 🇨🇳 위해 창고 재고 = 잔여수량(수량 − 출고예정, 와우출고 예약을 뺀 값 — 🇰🇷 rk_stocks 가 배정분을 이미 뺀 것과 같다) — routes/rkWow.js
            rkWow.available().then((qty) => ({ qty })).catch((cnStockErr) => {
                console.error('위해 창고 재고 조회 실패:', cnStockErr);
                return { err: cnStockErr.message || String(cnStockErr) };
            }),
            // 6단계: 쿠팡 발주내역 최근 8주 (주간 열)
            rkShared.chunkedPool(bcAll, 50, (batch) => pagedQuery(
                () => supabase.from('coupang_order_history')
                    .select('sku_barcode, order_qty, order_date')
                    .in('sku_barcode', batch)
                    .gte('order_date', cutoff56.toISOString()),
                'Supabase 발주내역 조회 오류:'), POOL).catch((histErr) => {
                    console.error('발주내역 집계 실패:', histErr);
                    warnings.push('주간 발주내역(-1-2W ~ -7-8W)을 불러오지 못했습니다');
                    return [];
                }),
            cnPromise,
        ]);
        if (cn.err) throw cn.err;   // 재고정리 잔여 — 핵심 수치

        // 2.5단계 병합: 출고스캔 → 스캔수량에 포함
        const shipScanMap = new Map();
        scanRows.forEach(r => {
            if (!r.barcode || !r.order_number) return;
            // 집계 대상 발주서의 스캔만 반영 (삭제/기간외 발주서의 잔여 스캔 제외)
            if (!validPairs.has(r.order_number + '|' + r.barcode)) return;
            shipScanMap.set(r.barcode, (shipScanMap.get(r.barcode) || 0) + (parseInt(r.qty) || 0));
        });
        barcodeMap.forEach(item => { item.총스캔수량 += (shipScanMap.get(item.상품바코드) || 0); });

        // barcode → skuId 매핑
        const barcodeToSku = new Map();
        // barcode → 이미지 URL 매핑 (rk_inventories.img)
        const barcodeToImg = new Map();
        // barcode → 매입가 (rk_inventories.purchase_price) — 화면이 쿠팡 판매가(광고결과)와 비교해 [가격오류]를 표시한다 (2026-10-20)
        const barcodeToPurchase = new Map();
        // barcode → 이우주문(항상 이우) — 상품정보에 없는 바코드는 없음(null): 화면이 🌳·위해 를 막는다 (2026-10-28 · 2026-11-24 이우/위해 뒤집음)
        const barcodeToYiwu = new Map();
        invRows.forEach(r => {
            if (r.barcode) barcodeToYiwu.set(r.barcode, barcodeToYiwu.get(r.barcode) === true || r.yiwu_order === true);
            if (r.barcode && r.sku_id) barcodeToSku.set(r.barcode, r.sku_id);
            if (r.barcode && r.img) barcodeToImg.set(r.barcode, r.img);
            if (r.barcode && r.purchase_price != null) barcodeToPurchase.set(r.barcode, Number(r.purchase_price));
        });

        // 3단계: 부족수량(= 발주 − 스캔, 표시·정렬용) 계산 — 거르지 않고 전부 담는다
        //   (2026-10-28 전체/재고부족/입고재고 모드를 없앴다 — 기간 안의 발주 상품을 전부 보여 준다)
        const shortageList = [];
        barcodeMap.forEach(item => {
            const 부족수량 = item.총발주수량 - item.총스캔수량;
            shortageList.push({
                ...item,
                부족수량,
                부족률: item.총발주수량 > 0 ? Math.round((부족수량 / item.총발주수량) * 100 * 10) / 10 : 0,
                skuId: barcodeToSku.get(item.상품바코드) || ''
            });
        });

        // 재고정리 잔여 = 아이템수량(quantity) − 출고(rk_cn_shipping ship_qty) − 재고원장(rk_cn_stock_arranges qty), 바코드별 합
        const remainMap = new Map();    // barcode → 잔여합 (5.7단계 잔여 열)
        {
            const shipByItem = new Map();
            for (const a of cn.shipping) shipByItem.set(a.shipment_item_id, (shipByItem.get(a.shipment_item_id) || 0) + (a.ship_qty || 0));
            const arrByItem = new Map();
            for (const a of cn.arranges) arrByItem.set(a.shipment_item_id, (arrByItem.get(a.shipment_item_id) || 0) + (a.qty || 0));
            for (const it of cn.items) {
                const remaining = (parseInt(it.quantity) || 0) - (shipByItem.get(it.id) || 0) - (arrByItem.get(it.id) || 0);
                if (remaining > 0 && it.barcode) {
                    remainMap.set(it.barcode, (remainMap.get(it.barcode) || 0) + remaining);
                }
            }
        }

        // 5단계: forecast 데이터 병합
        const forecastMap = new Map();
        forecastRows.forEach(item => {
            forecastMap.set(item.sku, { cForecast: item.forecast_0w, cForecast2W: item.forecast_2w });
        });
        shortageList.forEach(item => {
            const forecast = forecastMap.get(item.skuId) || {};
            item.cForecast = forecast.cForecast || 0;
            item.cForecast2W = forecast.cForecast2W || 0;
        });

        // 5.5단계 병합
        const yiwuMap = new Map(); // barcode → sum of order_qty
        yiwuRows.forEach(r => {
            yiwuMap.set(r.barcode, (yiwuMap.get(r.barcode) || 0) + (r.order_qty || 0) - (r.cancel_qty || 0));
        });
        // 5.55단계 병합 — '주문' 열 = 이우 + 위해 🛒 + 위해 📦 (배송유형 무관, 바코드 기준)
        //   위해를 못 불러왔으면 위해 값은 null(모름)로 두고 합계는 이우만 — 화면이 경고를 띄운다
        const weihaiOk = !weihai.err;
        if (!weihaiOk) res.set('X-Weihai-Error', encodeURIComponent(weihai.err));
        const cnStockOk = !cnStock.err;
        if (!cnStockOk) res.set('X-CnStock-Error', encodeURIComponent(cnStock.err));
        if (warnings.length) res.set('X-Shortage-Warn', encodeURIComponent(warnings.join(' · ')));
        shortageList.forEach(item => {
            const bc = item.상품바코드;
            item.yiwuTotalQty = yiwuMap.get(bc) || 0;
            item.weihaiCartQty = weihaiOk ? (weihai.cart.get(bc) || 0) : null;
            item.weihaiOrderQty = weihaiOk ? (weihai.order.get(bc) || 0) : null;
            item.orderTotalQty = item.yiwuTotalQty + (item.weihaiCartQty || 0) + (item.weihaiOrderQty || 0);
        });

        // 5.6단계 병합
        const stockMap = new Map();     // barcode → { sum, has }
        stockRows.forEach(r => {
            if (!r.barcode) return;
            const cur = stockMap.get(r.barcode) || { sum: 0, has: false };
            if (r.qty != null) { cur.sum += (parseInt(r.qty) || 0); cur.has = true; }
            stockMap.set(r.barcode, cur);
        });
        // '재고' 열 = 🇰🇷 재고관리(rk_stocks) + 🇨🇳 위해 창고(5.65단계) — 바코드 기준 (2026-11-15)
        //   🇰🇷 rk_stocks 행이 없거나 qty 가 전부 NULL → null(모름), 🇨🇳 를 못 불러왔으면 null — 합계엔 아는 값만 더하고 화면이 알린다
        //   둘 다 없고(🇰🇷 null) 🇨🇳 도 0 이면 예전처럼 빈칸(null)
        shortageList.forEach(item => {
            const s = stockMap.get(item.상품바코드);
            const kr = (!s || !s.has) ? null : Math.max(0, s.sum);
            const cnQty = cnStockOk ? Math.max(0, cnStock.qty.get(item.상품바코드) || 0) : null;
            item.stockKrQty = kr;
            item.stockCnQty = cnQty;
            item.재고 = (kr == null && !cnQty) ? null : (kr || 0) + (cnQty || 0);
        });

        // 5.7단계: 잔여 = 재고정리(stockArrange) '처리중'(pending) 남은수량 바코드별 합 (위에서 계산한 remainMap)
        //   출고코드가 남아있는(아직 처리 안 된) 데이터만 집계됨
        shortageList.forEach(item => {
            item.remainQty = remainMap.get(item.상품바코드) || 0;
            item.img = barcodeToImg.get(item.상품바코드) || '';
            item.purchasePrice = barcodeToPurchase.has(item.상품바코드) ? barcodeToPurchase.get(item.상품바코드) : null;
            item.yiwuOrder = barcodeToYiwu.has(item.상품바코드) ? barcodeToYiwu.get(item.상품바코드) : null;
        });

        // 6단계 병합: 발주내역 기반 2주 구간별 집계 (-1-2W, -3-4W, -5-6W, -7-8W)
        const historyMap = new Map(); // barcode → [{qty, date}]
        histRows.forEach(r => {
            if (!historyMap.has(r.sku_barcode)) {
                historyMap.set(r.sku_barcode, []);
            }
            historyMap.get(r.sku_barcode).push({
                qty: r.order_qty || 0,
                date: new Date(r.order_date)
            });
        });

        // 각 상품별 exclusive 2주 구간 합산
        shortageList.forEach(item => {
            const records = historyMap.get(item.상품바코드) || [];
            item.w12 = records.filter(r => r.date >= cutoff14).reduce((s, r) => s + r.qty, 0);
            item.w34 = records.filter(r => r.date >= cutoff28 && r.date < cutoff14).reduce((s, r) => s + r.qty, 0);
            item.w56 = records.filter(r => r.date >= cutoff42 && r.date < cutoff28).reduce((s, r) => s + r.qty, 0);
            item.w78 = records.filter(r => r.date >= cutoff56 && r.date < cutoff42).reduce((s, r) => s + r.qty, 0);
        });

        // 부족수량 내림차순 정렬
        shortageList.sort((a, b) => b.부족수량 - a.부족수량);

        res.json(shortageList);
    } catch (error) {
        console.error('상품부족 데이터 조회 오류:', error);
        res.status(500).json({ error: '상품부족 데이터를 불러오는데 실패했습니다.' });
    }
});

// ✅ 상품부족 엑셀 내보내기 API
app.post('/api/shortage/export', async (req, res) => {
    try {
        const { data } = req.body;
        if (!data || !data.length) {
            return res.status(400).json({ error: '내보낼 데이터가 없습니다.' });
        }

        const workbook = await XlsxPopulate.fromBlankAsync();
        const sheet = workbook.sheet(0).name('상품부족');

        // 헤더
        const headers = ['No.', '상품바코드', '상품이름', '총 발주수량', '총 스캔수량', '부족수량', '부족률(%)', '비고'];
        headers.forEach((header, i) => {
            sheet.cell(1, i + 1).value(header).style({
                bold: true,
                fill: 'f8f8f8',
                border: true,
                horizontalAlignment: 'center'
            });
        });

        // 데이터
        data.forEach((item, rowIdx) => {
            const row = rowIdx + 2;
            sheet.cell(row, 1).value(rowIdx + 1);
            sheet.cell(row, 2).value(item.상품바코드 || '');
            sheet.cell(row, 3).value(item.상품이름 || '');
            sheet.cell(row, 4).value(item.총발주수량 || 0);
            sheet.cell(row, 5).value(item.총스캔수량 || 0);
            sheet.cell(row, 6).value(item.부족수량 || 0);
            sheet.cell(row, 7).value(item.부족률 || 0);
            sheet.cell(row, 8).value('');

            // 셀 스타일
            for (let col = 1; col <= 8; col++) {
                sheet.cell(row, col).style({ border: true });
            }
        });

        // 열 너비 설정
        sheet.column(1).width(6);
        sheet.column(2).width(18);
        sheet.column(3).width(30);
        sheet.column(4).width(14);
        sheet.column(5).width(14);
        sheet.column(6).width(12);
        sheet.column(7).width(12);
        sheet.column(8).width(20);

        const buffer = await workbook.outputAsync();

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent('상품부족_' + new Date().toISOString().slice(0, 10) + '.xlsx')}"` );
        res.send(buffer);
    } catch (error) {
        console.error('상품부족 엑셀 내보내기 오류:', error);
        res.status(500).json({ error: '엑셀 내보내기에 실패했습니다.' });
    }
});

// ==================== 쿠팡주간예상 업로드 API ====================
// Supabase 테이블 생성 SQL (SQL Editor에서 실행):
// CREATE TABLE coupang_weekly_forecast (
//   id uuid default gen_random_uuid() primary key,
//   vendor_id text,
//   sku text not null,
//   sku_name text,
//   forecast_0w numeric default 0,
//   forecast_1w numeric default 0,
//   forecast_2w numeric default 0,
//   forecast_3w numeric default 0,
//   forecast_4w numeric default 0,
//   created_at timestamptz default now()
// );
// CREATE INDEX idx_cwf_sku ON coupang_weekly_forecast(sku);

app.post('/api/shortage/forecast/upload', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: '파일이 업로드되지 않았습니다.' });
        }

        const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
        const worksheet = workbook.Sheets['Sheet 1'];
        if (!worksheet) {
            return res.status(400).json({ error: "'Sheet 1' 시트를 찾을 수 없습니다." });
        }

        const data = xlsx.utils.sheet_to_json(worksheet, { header: 'A', defval: '' });

        if (data.length < 4) {
            return res.status(400).json({ error: '데이터가 부족합니다. 최소 4행이 필요합니다.' });
        }

        // Row 4+ (index 3+): 실제 데이터
        const dataRows = data.slice(3);
        const records = [];

        for (const row of dataRows) {
            const sku = String(row['B'] || '').trim();
            if (!sku) continue;

            records.push({
                vendor_id: String(row['A'] || '').trim(),
                sku: sku,
                sku_name: String(row['C'] || '').trim(),
                forecast_0w: Number(row['D']) || 0,
                forecast_1w: Number(row['E']) || 0,
                forecast_2w: Number(row['F']) || 0,
                forecast_3w: Number(row['G']) || 0,
                forecast_4w: Number(row['H']) || 0,
            });
        }

        if (records.length === 0) {
            return res.status(400).json({ error: '유효한 데이터가 없습니다.' });
        }

        console.log(`쿠팡주간예상 업로드 시작: ${records.length}건`);

        // 1단계: 기존 데이터 전체 삭제
        const { error: deleteError } = await supabase
            .from('coupang_weekly_forecast')
            .delete()
            .neq('id', '00000000-0000-0000-0000-000000000000');

        if (deleteError) {
            console.error('Supabase 삭제 오류:', deleteError);
            throw deleteError;
        }

        // 2단계: 배치 INSERT (1000건씩)
        const BATCH_SIZE = 1000;
        let insertedCount = 0;

        for (let i = 0; i < records.length; i += BATCH_SIZE) {
            const batch = records.slice(i, i + BATCH_SIZE);
            const { error: insertError } = await supabase
                .from('coupang_weekly_forecast')
                .insert(batch);

            if (insertError) {
                console.error(`Supabase 삽입 오류 (batch ${Math.floor(i / BATCH_SIZE) + 1}):`, insertError);
                throw insertError;
            }
            insertedCount += batch.length;
            console.log(`배치 ${Math.floor(i / BATCH_SIZE) + 1} 완료: ${insertedCount}/${records.length}`);
        }

        console.log(`쿠팡주간예상 업로드 완료: ${insertedCount}건`);

        res.json({
            success: true,
            message: `${insertedCount}건의 예측 데이터가 업로드되었습니다.`,
            count: insertedCount
        });
    } catch (error) {
        console.error('쿠팡주간예상 업로드 오류:', error);
        res.status(500).json({ error: '예측 데이터 업로드에 실패했습니다.', detail: error.message });
    }
});

// ==================== 쿠팡발주내역 업로드 API ====================
// Supabase 테이블 생성 SQL (SQL Editor에서 실행):
// CREATE TABLE coupang_order_history (
//   id               uuid        default gen_random_uuid() primary key,
//   order_number     text        not null,       -- A: 발주번호
//   order_type       text,                       -- B: 발주유형
//   order_status     text,                       -- C: 발주현황
//   sku_id           text,                       -- D: SKU ID
//   sku_name         text,                       -- E: SKU 이름
//   sku_barcode      text        not null,       -- F: SKU Barcode
//   logistics_center text,                       -- G: 물류센터
//   scheduled_date   text,                       -- H: 입고예정일
//   order_date       timestamptz,                -- I: 발주일
//   order_qty        integer     default 0,      -- J: 발주수량
//   confirmed_qty    integer     default 0,      -- K: 확정수량
//   received_qty     integer     default 0,      -- L: 입고수량
//   purchase_type    text,                       -- M: 매입유형
//   immunity         text,                       -- N: 면역여부
//   production_year  text,                       -- O: 생산년도
//   manufacture_date text,                       -- P: 제조일자
//   expiry_date      text,                       -- Q: 유통(소비)기한
//   purchase_price   numeric     default 0,      -- R: 매입가
//   supply_price     numeric     default 0,      -- S: 공급가
//   vat              numeric     default 0,      -- T: 부가세
//   total_purchase_amount numeric default 0,     -- U: 총발주 매입금
//   receiving_amount numeric     default 0,      -- V: 입고금액
//   xdock            text,                       -- W: Xdock
//   created_at       timestamptz default now(),
//   UNIQUE(order_number, sku_barcode)
// );
// CREATE INDEX idx_coh_sku_barcode ON coupang_order_history(sku_barcode);
// CREATE INDEX idx_coh_order_date  ON coupang_order_history(order_date);

app.post('/api/shortage/order-history/batch', async (req, res) => {
    try {
        const { rows } = req.body;
        if (!rows || !Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ error: '데이터가 없습니다.' });
        }

        const { error } = await supabase
            .from('coupang_order_history')
            .upsert(rows, {
                onConflict: 'order_number,sku_barcode',
                ignoreDuplicates: true
            });

        if (error) {
            console.error('Supabase 발주내역 삽입 오류:', error);
            throw error;
        }

        res.json({ success: true, sent: rows.length });
    } catch (error) {
        console.error('발주내역 배치 저장 오류:', error);
        res.status(500).json({ error: '발주내역 저장에 실패했습니다.', detail: error.message });
    }
});

// 발주내역 총 건수 조회
app.get('/api/shortage/order-history/count', async (req, res) => {
    try {
        const { count, error } = await supabase
            .from('coupang_order_history')
            .select('*', { count: 'exact', head: true });

        if (error) throw error;
        res.json({ count: count || 0 });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ==================== 바코드별 월별 발주량 조회 API ====================
app.get('/api/shortage/order-history/monthly/:barcode', async (req, res) => {
    try {
        const { barcode } = req.params;
        if (!barcode) return res.status(400).json({ error: '바코드가 필요합니다.' });

        // 전체 데이터 조회 (Supabase 기본 limit 1000 → 페이지네이션)
        let allData = [];
        let from = 0;
        const PAGE = 1000;
        while (true) {
            const { data, error } = await supabase
                .from('coupang_order_history')
                .select('order_date, order_qty')
                .eq('sku_barcode', barcode)
                .not('order_date', 'is', null)
                .order('order_date', { ascending: true })
                .range(from, from + PAGE - 1);

            if (error) throw error;
            if (!data || data.length === 0) break;
            allData = allData.concat(data);
            if (data.length < PAGE) break;
            from += PAGE;
        }

        // 월별 집계 (YYYY-MM 기준)
        const monthlyMap = new Map();
        allData.forEach(r => {
            const d = new Date(r.order_date);
            const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
            monthlyMap.set(key, (monthlyMap.get(key) || 0) + (r.order_qty || 0));
        });

        // 발주수량이 있는 월만 반환
        const result = Array.from(monthlyMap.entries())
            .filter(([, qty]) => qty > 0)
            .map(([month, qty]) => ({ month, qty }));

        res.json(result);
    } catch (error) {
        console.error('월별 발주량 조회 오류:', error);
        res.status(500).json({ error: error.message });
    }
});

// ✅ yiwu_br_orders 바코드별 상세 조회 (입고 셀 팝업용)
app.get('/api/shortage/yiwu-orders/:barcode', async (req, res) => {
    try {
        const { barcode } = req.params;
        if (!barcode) return res.status(400).json({ error: '바코드가 필요합니다.' });

        let allData = [];
        let from = 0;
        const PAGE = 1000;
        while (true) {
            const { data, error } = await supabase
                .from('yiwu_br_orders')
                .select('date, order_qty, cancel_qty, shipment_qty, second_shipment_qty, note, shipment_no')
                .eq('barcode', barcode)
                .order('date', { ascending: false })
                .range(from, from + PAGE - 1);

            if (error) throw error;
            if (!data || data.length === 0) break;
            allData = allData.concat(data);
            if (data.length < PAGE) break;
            from += PAGE;
        }

        res.json(allData);
    } catch (error) {
        console.error('yiwu_br_orders 상세 조회 오류:', error);
        res.status(500).json({ error: error.message });
    }
});

// ==================== 상품부족 입력값 임시저장 API ====================

// GET: 저장된 입력값 전체 조회
//   ?detail=1 — 주문목록용: 상품정보(rk_inventories)의 SKU·상품명·이우주문을 붙인다 (상품정보에 없는 바코드는 yiwuOrder null) (2026-10-29)
app.get('/api/shortage/save-temp', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('coupang_order_save_temp')
            .select('barcode, qty, route_mark');
        if (error) throw error;
        const rows = data || [];
        if (req.query.detail === '1' && rows.length) {
            const info = new Map();   // barcode → { skuId, name, yiwuOrder }
            const barcodes = [...new Set(rows.map(r => r.barcode).filter(Boolean))];
            for (let i = 0; i < barcodes.length; i += 200) {
                const { data: inv, error: invError } = await supabase
                    .from('rk_inventories')
                    .select('barcode, sku_id, name, yiwu_order')
                    .in('barcode', barcodes.slice(i, i + 200));
                if (invError) throw invError;
                (inv || []).forEach(r => {
                    const prev = info.get(r.barcode);
                    info.set(r.barcode, {
                        skuId: (prev && prev.skuId) || (r.sku_id == null ? '' : String(r.sku_id)),
                        name: (prev && prev.name) || r.name || '',
                        yiwuOrder: (prev && prev.yiwuOrder === true) || r.yiwu_order === true,
                    });
                });
            }
            rows.forEach(r => {
                const it = info.get(r.barcode);
                r.skuId = it ? it.skuId : '';
                r.name = it ? it.name : '';
                r.yiwuOrder = it ? it.yiwuOrder : null;
            });
        }
        res.json(rows);
    } catch (error) {
        console.error('임시저장 조회 오류:', error);
        res.status(500).json({ error: error.message });
    }
});

// 이우주문 표시 — none(빈칸·항상 위해) | tree(🌳 항상 이우) | sprout(🌱 이번만 이우) | weihai(이번만 위해) · 정의: supabase/rk_yiwu_route.sql
const ROUTE_MARKS = ['none', 'tree', 'sprout', 'weihai'];
const routeMarkOf = v => (ROUTE_MARKS.includes(v) ? v : null);

// POST: 입력값 일괄 저장 (DELETE-all + INSERT)  items:[{ barcode, qty, route_mark }]
//   수량이 있거나 표시를 고른 행만 남긴다 (둘 다 없으면 저장할 것이 없다)
app.post('/api/shortage/save-temp', async (req, res) => {
    try {
        const { items: raw } = req.body;
        if (!raw || !Array.isArray(raw)) {
            return res.status(400).json({ error: '저장할 데이터가 없습니다.' });
        }
        const seen = new Set();
        const items = [];
        for (const it of raw) {
            const barcode = String((it && it.barcode) || '').trim();
            const qty = Number(it && it.qty);
            const route_mark = routeMarkOf(it && it.route_mark);
            const hasQty = Number.isInteger(qty) && qty > 0;
            if (!barcode || seen.has(barcode) || (!hasQty && !route_mark)) continue;
            seen.add(barcode);
            items.push({ barcode, qty: hasQty ? qty : null, route_mark });
        }

        // 1단계: 기존 데이터 전체 삭제
        const { error: deleteError } = await supabase
            .from('coupang_order_save_temp')
            .delete()
            .neq('id', '00000000-0000-0000-0000-000000000000');
        if (deleteError) throw deleteError;

        // 2단계: 새 데이터 INSERT
        if (items.length > 0) {
            const { error: insertError } = await supabase
                .from('coupang_order_save_temp')
                .insert(items);
            if (insertError) throw insertError;
        }

        res.json({ success: true, count: items.length });
    } catch (error) {
        console.error('임시저장 오류:', error);
        res.status(500).json({ error: error.message });
    }
});

// DELETE: 입력값 전체 초기화
app.delete('/api/shortage/save-temp', async (req, res) => {
    try {
        const { error } = await supabase
            .from('coupang_order_save_temp')
            .delete()
            .neq('id', '00000000-0000-0000-0000-000000000000');
        if (error) throw error;
        res.json({ success: true });
    } catch (error) {
        console.error('임시저장 초기화 오류:', error);
        res.status(500).json({ error: error.message });
    }
});

// ==================== 상품부족 스냅샷 API ====================
//   화면에 불러와 있던 행 전체 + 입력 수량 + 조회 조건을 이름을 붙여 통째로 보관한다.
//   테이블: rk_shortage_snapshots(헤더) / rk_shortage_snapshot_items(행, row jsonb 원본)
//   정의 사본: supabase/rk_shortage_snapshots.sql
const SNAPSHOT_PAGE = 1000;   // Supabase 1회 조회 상한
const SNAPSHOT_INSERT_CHUNK = 500;
const snapInt = v => (v == null || v === '' || isNaN(Number(v))) ? null : Math.round(Number(v));
const snapNum = v => (v == null || v === '' || isNaN(Number(v))) ? null : Number(v);

// GET: 스냅샷 목록 (최신순)
app.get('/api/shortage/snapshots', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('rk_shortage_snapshots')
            .select('id, name, mode, start_date, end_date, row_count, input_count, created_at')
            .order('created_at', { ascending: false });
        if (error) throw error;
        res.json(data || []);
    } catch (error) {
        console.error('스냅샷 목록 오류:', error);
        res.status(500).json({ error: error.message });
    }
});

// POST: 스냅샷 저장  { name, mode, startDate, endDate, overwrite, rows:[{ row, inputQty }] }
//   같은 이름이 있으면 409 { exists:true } — overwrite:true 로 다시 보내면 기존 것을 지우고 새로 저장
app.post('/api/shortage/snapshots', async (req, res) => {
    try {
        const { name, mode, startDate, endDate, overwrite, rows } = req.body || {};
        const snapName = String(name || '').trim();
        if (!snapName) return res.status(400).json({ error: '스냅샷 이름이 없습니다.' });
        if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: '저장할 행이 없습니다.' });

        const { data: existing, error: findErr } = await supabase
            .from('rk_shortage_snapshots').select('id').eq('name', snapName).maybeSingle();
        if (findErr) throw findErr;
        if (existing) {
            if (!overwrite) return res.status(409).json({ exists: true, error: '같은 이름의 스냅샷이 있습니다.' });
            const { error: delErr } = await supabase.from('rk_shortage_snapshots').delete().eq('id', existing.id);
            if (delErr) throw delErr;
        }

        const inputCount = rows.filter(r => snapInt(r.inputQty) > 0).length;
        const { data: head, error: headErr } = await supabase
            .from('rk_shortage_snapshots')
            .insert({
                name: snapName,
                mode: mode || null,
                start_date: startDate || null,
                end_date: endDate || null,
                row_count: rows.length,
                input_count: inputCount,
            })
            .select('id').single();
        if (headErr) throw headErr;

        const items = rows.map((r, i) => {
            const row = r.row || {};
            return {
                snapshot_id: head.id,
                seq: i,
                sku_id: row.skuId || null,
                barcode: row.상품바코드 || null,
                product_name: row.상품이름 || null,
                img: row.img || null,
                order_qty: snapInt(row.총발주수량),
                scan_qty: snapInt(row.총스캔수량),
                shortage_qty: snapInt(row.부족수량),
                input_qty: snapInt(r.inputQty),
                route_mark: routeMarkOf(r.routeMark),
                remain_qty: snapInt(row.remainQty),
                yiwu_qty: snapInt(row.yiwuTotalQty),
                stock_qty: snapInt(row.재고),
                c_forecast: snapNum(row.cForecast),
                c_forecast_2w: snapNum(row.cForecast2W),
                w78: snapInt(row.w78),
                w56: snapInt(row.w56),
                w34: snapInt(row.w34),
                w12: snapInt(row.w12),
                row,
            };
        });
        for (let i = 0; i < items.length; i += SNAPSHOT_INSERT_CHUNK) {
            const { error: insErr } = await supabase
                .from('rk_shortage_snapshot_items').insert(items.slice(i, i + SNAPSHOT_INSERT_CHUNK));
            if (insErr) {
                // 절반만 들어간 스냅샷은 남기지 않는다 (cascade 로 행도 함께 삭제)
                await supabase.from('rk_shortage_snapshots').delete().eq('id', head.id);
                throw insErr;
            }
        }
        res.json({ success: true, id: head.id, name: snapName, count: rows.length, inputCount });
    } catch (error) {
        console.error('스냅샷 저장 오류:', error);
        res.status(500).json({ error: error.message });
    }
});

// GET: 스냅샷 하나 불러오기 → { snapshot, rows:[{ row, inputQty }] }  (저장 순서대로 전부)
app.get('/api/shortage/snapshots/:id', async (req, res) => {
    try {
        const { data: snapshot, error: headErr } = await supabase
            .from('rk_shortage_snapshots')
            .select('id, name, mode, start_date, end_date, row_count, input_count, created_at')
            .eq('id', req.params.id).maybeSingle();
        if (headErr) throw headErr;
        if (!snapshot) return res.status(404).json({ error: '스냅샷이 없습니다.' });

        const rows = [];
        for (let from = 0; ; from += SNAPSHOT_PAGE) {
            const { data, error } = await supabase
                .from('rk_shortage_snapshot_items')
                .select('row, input_qty, route_mark')
                .eq('snapshot_id', snapshot.id)
                .order('seq', { ascending: true })
                .range(from, from + SNAPSHOT_PAGE - 1);
            if (error) throw error;
            (data || []).forEach(d => rows.push({ row: d.row, inputQty: d.input_qty, routeMark: d.route_mark || null }));
            if (!data || data.length < SNAPSHOT_PAGE) break;
        }
        res.json({ snapshot, rows });
    } catch (error) {
        console.error('스냅샷 불러오기 오류:', error);
        res.status(500).json({ error: error.message });
    }
});

// DELETE: 스냅샷 삭제 (행은 cascade)
app.delete('/api/shortage/snapshots/:id', async (req, res) => {
    try {
        const { error } = await supabase.from('rk_shortage_snapshots').delete().eq('id', req.params.id);
        if (error) throw error;
        res.json({ success: true });
    } catch (error) {
        console.error('스냅샷 삭제 오류:', error);
        res.status(500).json({ error: error.message });
    }
});

server.listen(PORT, () => {
  console.log(`서버 실행 중 👉 http://localhost:${PORT}`);
});
