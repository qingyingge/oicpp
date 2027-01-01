#include <iostream>

int main() {
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);

    constexpr int count = 24;
    for (int i = 0; i < count; ++i) {
        if (i) std::cout << ' ';
        std::cout << ((i * 1103515245u + 12345u) % 100000u);
    }
    std::cout << '\n';
    return 0;
}
