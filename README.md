# Bomix
Bomix v7

Game truyền bom chibi chơi trực tiếp trên trình duyệt điện thoại và máy tính.

## Cách đưa lên GitHub Pages

1. Giải nén file zip này.
2. Tạo một repository mới trên GitHub.
3. Upload tất cả các file bên trong thư mục đã giải nén lên repository, gồm `index.html`, `og-image.jpg`, `favicon.png`, `icon-192.png`, `apple-touch-icon.png`, `manifest.webmanifest`, `README.md` và `.nojekyll`.
   - Không upload nguyên file `.zip` nếu muốn GitHub Pages chạy game, vì GitHub không tự giải nén file zip trong repository.
   - `index.html` phải nằm ở thư mục gốc của repository.
4. Vào **Settings > Pages** của repository.
5. Ở mục **Build and deployment**, chọn **Deploy from a branch**.
6. Chọn nhánh `main` và thư mục `/ (root)`, rồi bấm **Save**.
7. Chờ GitHub tạo link dạng `https://ten-github.github.io/ten-repository/`.

## Cách chơi

- Nhập tên, chọn avatar chibi rồi vào sảnh.
- Bấm **Chơi nhanh với máy** và chọn ván 5, 10 hoặc 20 người.
- Khi bạn giữ bom, chạm vào một người còn sống để chuyền bom.
- Bom nổ bí mật trong khoảng 5 đến 10 giây. Chuyền bom không đặt lại thời gian nổ và game không hiện đếm ngược.
- Người thua bị trừ 1 điểm. Người thắng cuối cùng nhận toàn bộ điểm của những người thua.

## Lưu dữ liệu

Bản GitHub Pages này là bản tĩnh. Hồ sơ, điểm và bảng xếp hạng được lưu bằng `localStorage` trên chính trình duyệt của người chơi. Các đối thủ trong phòng là bot mô phỏng, chưa phải người chơi thật qua mạng.

## Ảnh biểu tượng khi chia sẻ link

Bản này đã kèm biểu tượng quả bom để hiện ảnh xem trước khi chia sẻ link qua Zalo và Messenger:

- `og-image.jpg`: ảnh xem trước 1200x630 dùng cho Zalo, Messenger và Facebook.
- `favicon.png`, `icon-192.png`, `apple-touch-icon.png`: biểu tượng trên tab trình duyệt và khi thêm vào màn hình chính.
- `manifest.webmanifest`: thông tin tên và biểu tượng của game.

Khi upload lên GitHub, nhớ upload cả các file ảnh này cùng thư mục với `index.html`, không chỉ upload riêng `index.html`.

Nếu đã chia sẻ link cũ trước đó, Zalo và Messenger có thể còn nhớ ảnh xem trước cũ một thời gian. Hãy thử chia sẻ link kèm đuôi mới, ví dụ thêm `?v=4` ở cuối link, hoặc chờ bộ nhớ đệm của ứng dụng cập nhật.

Link ảnh xem trước trong `index.html` đã để dạng đầy đủ `https://carotheooo.github.io/Boomix/og-image.jpg?v=4` để Zalo và Messenger đọc được. Sau khi upload bản mới và chờ GitHub Pages cập nhật, hãy chia sẻ link `https://carotheooo.github.io/Boomix/?v=4` để tránh ảnh xem trước cũ trong bộ nhớ đệm.

## Nhân vật

Màn hình vào game có **48 tạo hình nhân vật** để chọn: 8 mẫu cũ và 40 mẫu mới. Các mẫu mới gồm thêm kiểu tóc búi đôi, tóc bob, tóc xoăn dài tết lệch, tóc ngắn dựng, nhiều màu tóc và màu hán phục hơn, phụ kiện tai mèo, sừng rồng, vòng hào quang, kẹp sao, cánh tiên, hào quang đỏ và tia lửa hoa. Lưới chọn nhân vật vuốt xuống được trên điện thoại. Nhân vật đã chọn được lưu cùng hồ sơ và điểm.

Tên hiển thị khi chia sẻ link qua Zalo và Messenger là **Bomix**, kèm biểu tượng quả bom. Sau khi upload bản này, hãy chia sẻ link `https://carotheooo.github.io/Boomix/?v=4` để tránh bản xem trước cũ trong bộ nhớ đệm.
